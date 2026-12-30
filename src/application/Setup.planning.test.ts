import { posix } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { runSetup } from "./Setup.js";
import { manualRegistrationRemediation } from "./SupportedClients.js";
import {
  setupClientAt,
  supportedClientRegistrationProfile,
} from "../../tests/fixtures/clientRegistrationProfile.js";
import type { SetupProgressEvent } from "./SetupTypes.js";
import type { ClientRegistrationStatus } from "./ClientRegistrationStatus.js";
import {
  createSupportedUbuntu,
  FakeSetupHost,
  options,
} from "./Setup.fixture.js";
import { SetupSkillInstallError } from "./SetupSkill.js";
import { err, ok } from "../domain/result.js";
import { HopperReleaseError } from "./HopperReleaseFeed.js";

const linkedSkillFailure = () =>
  new SetupSkillInstallError({
    path: "/fixture/home/.claude/skills/reverse-engineer-anything",
    stage: "prepare",
    reason: "Skill directory is a symbolic link",
    rollbackFailures: [],
    recoveryBackupPaths: [],
    cause: undefined,
  });

describe("Linux publisher cache approval", () => {
  it.each([true, false])(
    "discloses the selected cache or blocks an unresolved path before approval: %s",
    async (valid) => {
      const host = Object.assign(new FakeSetupHost("linux"), {
        linuxHopperReleaseCache: valid
          ? ok("/caller/cache/rea/hopper-releases")
          : err(
              new HopperReleaseError(
                "verification_unavailable",
                "Invalid selected cache path",
              ),
            ),
      });
      host.distribution = createSupportedUbuntu();
      const result = await runSetup(options(false, true), host);
      if (valid)
        expect(
          result.plannedActions.find(({ kind }) => kind === "install_hopper")
            ?.detail,
        ).toContain("/caller/cache/rea/hopper-releases/<launcher-sha256>");
      else
        expect(result).toMatchObject({
          status: "needs_human",
          plannedActions: [],
        });
      expect(host.hopperInstalls).toBe(0);
      expect(host.configurations).toBe(0);
      expect(host.skillInstalls).toBe(0);
    },
  );
});

describe("selected skill admission", () => {
  it.each(["codex", "shared"] as const)(
    "keeps %s choices when an unselected client is linked",
    async (choice) => {
      const host = new FakeSetupHost();
      host.hopper = "/Applications/Hopper";
      host.clients = [
        setupClientAt("claude_code", "/claude.json"),
        {
          name: "codex",
          registrationProfile: supportedClientRegistrationProfile("codex"),
          configPath: "/codex.toml",
          format: "toml",
        },
      ];
      host.validateSkillDirectories = async (ids) => {
        host.skillDirectoryValidations.push(ids);
        return ids.includes("claude_code")
          ? err(linkedSkillFailure())
          : ok(undefined);
      };
      const result = await runSetup(
        { ...options(false), structured: false },
        host,
        async (actions, context) => {
          if (context?.stage === "select") {
            expect(actions.some(({ kind }) => kind === "install_skill")).toBe(
              true,
            );
            return {
              approved: false,
              selectedActionIds:
                choice === "codex"
                  ? ["configure_client:codex"]
                  : ["install_skill"],
            };
          }
          return true;
        },
      );
      expect(result.status).toBe("ready");
      expect(host.skillInstalls).toBe(1);
      expect(host.configurations).toBe(choice === "codex" ? 1 : 0);
      expect(host.skillDirectoryValidations).toEqual(
        choice === "codex" ? [["codex"], ["codex"]] : [[], []],
      );
    },
  );

  it.each([
    { decision: "the offered skill ID", acceptAll: false },
    { decision: "accept all", acceptAll: true },
  ])(
    "keeps a CLI-only skill choice independent of detected personal copies ($decision)",
    async ({ acceptAll }) => {
      const host = new FakeSetupHost();
      host.hopper = "/Applications/Hopper";
      host.clients = [setupClientAt("claude_code", "/claude.json")];
      const offered: string[] = [];
      const result = await runSetup(
        { ...options(false), structured: false },
        host,
        async (actions, context) => {
          if (context?.stage === "select") {
            const skill = actions.find(({ kind }) => kind === "install_skill");
            offered.push(skill?.id ?? "");
            if (acceptAll) return true;
            return {
              approved: false,
              selectedActionIds: skill === undefined ? [] : [skill.id],
            };
          }
          return true;
        },
      );
      expect(offered).toEqual(["install_skill"]);
      expect(result.status).toBe("ready");
      expect(
        result.plannedActions.map(({ id, target }) => ({ id, target })),
      ).toEqual([
        {
          id: "install_skill",
          target: posix.join(
            "/fixture/home",
            ".agents",
            "skills",
            "reverse-engineer-anything",
          ),
        },
      ]);
      expect(result.appliedActions).toEqual(["installed_skill"]);
      expect(host.skillInstalls).toBe(1);
      expect(host.configurations).toBe(0);
      expect(host.skillDirectoryValidations).toEqual([[], []]);
    },
  );

  it("preselects detected agents that REA can connect", async () => {
    const host = new FakeSetupHost();
    host.hopper = "/Applications/Hopper";
    host.clients = [
      {
        name: "codex",
        registrationProfile: supportedClientRegistrationProfile("codex"),
        configPath: "/codex.toml",
        format: "toml",
      },
      {
        name: "claude_desktop",
        registrationProfile:
          supportedClientRegistrationProfile("claude_desktop"),
        configPath: "/claude_desktop.json",
        configPathError: "Register REA manually.",
      },
    ];
    host.availableClients = [
      ...host.clients,
      setupClientAt("cursor", "/cursor.json"),
    ];
    let preselected: readonly string[] | undefined;
    await runSetup(
      { ...options(false), structured: false },
      host,
      async (_actions, context) => {
        if (context?.stage === "select")
          preselected = context.selectedClientIds;
        return { approved: false, selectedActionIds: [], cancelled: true };
      },
    );
    expect(preselected).toEqual(["codex"]);
  });

  it("rechecks directory admission after approval before changing clients or Hopper", async () => {
    const host = new FakeSetupHost("linux");
    host.distribution = createSupportedUbuntu();
    host.clients = [setupClientAt("claude_code", "/claude.json")];
    let linked = false;
    host.validateSkillDirectories = async () =>
      linked ? err(linkedSkillFailure()) : ok(undefined);
    const result = await runSetup(
      {
        ...options(false, true),
        clientIds: ["claude_code"],
        structured: false,
      },
      host,
      async () => {
        linked = true;
        return true;
      },
    );
    expect(result).toMatchObject({
      status: "needs_human",
      code: "skill_install_failed",
      appliedActions: [],
    });
    expect(host.configurations).toBe(0);
    expect(host.hopperInstalls).toBe(0);
    expect(host.skillInstalls).toBe(0);
  });
});

describe("skill plan destinations", () => {
  it.each(["shared", "claude_code"])(
    "plans and installs only the missing %s copy while checking both destinations",
    async (missing) => {
      const host = new FakeSetupHost();
      const skillClientIds = ["shared", "claude_code"];
      host.skillNeedsInstall = async (ids) => ids.includes(missing);
      const install = vi.spyOn(host, "installSkill");
      const result = await runSetup(
        { ...options(true), clientIds: [], skillClientIds },
        host,
      );

      expect(result.plannedActions.map(({ id }) => id)).toEqual([
        missing === "shared" ? "install_skill" : "install_skill:claude_code",
      ]);
      expect(install).toHaveBeenCalledExactlyOnceWith([missing]);
      expect(host.skillDirectoryValidations).toEqual([
        skillClientIds,
        skillClientIds,
      ]);
      expect(host.doctorScopes.at(-1)?.skillClients).toEqual(skillClientIds);
    },
  );

  it("plans a Claude-only skill in its personal location", async () => {
    const host = new FakeSetupHost();
    host.clients = [setupClientAt("claude_code", "/claude.json")];

    const result = await runSetup(
      { ...options(false), clientIds: ["claude_code"] },
      host,
    );

    expect(
      result.plannedActions
        .filter(({ kind }) => kind === "install_skill")
        .map(({ target }) => target),
    ).toEqual([
      posix.join(
        "/fixture/home",
        ".claude",
        "skills",
        "reverse-engineer-anything",
      ),
    ]);
  });

  it("asks to quit a client that rewrites its file before approval", async () => {
    const host = new FakeSetupHost();
    host.clients = [
      {
        name: "claude_desktop",
        displayName: "Claude Desktop",
        registrationProfile:
          supportedClientRegistrationProfile("claude_desktop"),
        configPath: "/claude_desktop_config.json",
        quitBeforeSetup: true,
      },
      {
        name: "codex",
        registrationProfile: supportedClientRegistrationProfile("codex"),
        configPath: "/codex.toml",
        format: "toml",
      },
    ];

    const result = await runSetup(
      { ...options(false), clientIds: ["claude_desktop", "codex"] },
      host,
    );

    const prerequisites = Object.fromEntries(
      result.plannedActions
        .filter(({ kind }) => kind === "configure_client")
        .map(({ id, prerequisite }) => [id, prerequisite]),
    );
    expect(prerequisites).toEqual({
      "configure_client:claude_desktop":
        "Quit Claude Desktop fully before you approve (closing its window isn't enough), then start it again after setup.",
      "configure_client:codex": undefined,
    });
  });

  it("plans both shared and personal skill roots for mixed clients", async () => {
    const host = new FakeSetupHost();
    host.clients = [
      setupClientAt("claude_code", "/claude.json"),
      {
        name: "codex",
        registrationProfile: supportedClientRegistrationProfile("codex"),
        configPath: "/codex.toml",
        format: "toml",
      },
    ];

    const result = await runSetup(
      { ...options(false), clientIds: ["claude_code", "codex"] },
      host,
    );

    expect(
      result.plannedActions
        .filter(({ kind }) => kind === "install_skill")
        .map(({ target }) => target),
    ).toEqual([
      posix.join(
        "/fixture/home",
        ".agents",
        "skills",
        "reverse-engineer-anything",
      ),
      posix.join(
        "/fixture/home",
        ".claude",
        "skills",
        "reverse-engineer-anything",
      ),
    ]);
  });
});

describe("setup workflow", () => {
  it("blocks client registration when no executable entrypoint is available", async () => {
    const host = new FakeSetupHost("win32");
    host.registrationCommand = [];
    host.registrationCommandBlocker =
      "REA could not determine the current executable entrypoint.";
    host.clients = [setupClientAt("codex", "C:\\config\\codex.toml")];

    const result = await runSetup(
      { ...options(true), clientIds: ["codex"], installSkill: false },
      host,
    );

    expect(result.status).toBe("needs_human");
    expect(result.plannedActions).toEqual([]);
    expect(result.remediation).toBe(host.registrationCommandBlocker);
    expect(host.configurations).toBe(0);
  });

  it("keeps a relative Node registration out of setup defaults when cwd happens to match", async () => {
    const host = new FakeSetupHost();
    host.clients = [setupClientAt("cursor", "/cursor.json")];
    host.productRegistrations = [
      {
        client: "cursor",
        config_path: "/cursor.json",
        command_identity: "unknown",
        command: [process.execPath, "./rea.mjs", "mcp"],
        state: "stale",
        remediation: "Run rea setup to refresh this registration.",
      },
    ];

    const result = await runSetup(
      { ...options(false), clientIds: [], installSkill: false },
      host,
    );

    expect(result.clientStates).toContainEqual(
      expect.objectContaining({
        client: expect.objectContaining({ name: "cursor" }),
        status: "unknown",
        configured: false,
      }),
    );
    expect(result.plannedActions).toEqual([]);
    expect(host.configurations).toBe(0);
  });
});

describe("setup client selection", () => {
  it.each([
    {
      name: "explicit clients before detected clients without duplicates",
      selection: { clientIds: ["cursor", "codex", "cursor"] },
      expected: ["cursor", "codex"],
    },
    {
      name: "readiness-scope clients when no explicit list is supplied",
      selection: { readinessScope: { clients: ["cursor"] } },
      expected: ["cursor", "codex"],
    },
    {
      name: "only detected clients without an explicit selection",
      selection: {},
      expected: ["codex"],
    },
  ])("configures and verifies $name", async ({ selection, expected }) => {
    const host = new FakeSetupHost();
    host.hopper = "/Applications/Hopper";
    host.skill = "unchanged";
    const codex = {
      name: "codex",
      registrationProfile: supportedClientRegistrationProfile("codex"),
      configPath: "/codex.toml",
      format: "toml" as const,
    };
    host.clients = [
      codex,
      {
        name: "grok_bot",
        registrationProfile: supportedClientRegistrationProfile("grok_bot"),
        configPath: "/grokbot",
        format: "unsupported",
      },
    ];
    host.availableClients = [
      setupClientAt("cursor", "/cursor.json"),
      ...host.clients,
    ];

    const result = await runSetup(
      { ...options(true), ...selection, allDetectedClients: true },
      host,
    );

    expect(result.status).toBe("ready");
    expect(result.plannedActions.map(({ id }) => id)).toEqual(
      expected.map((id) => `configure_client:${id}`),
    );
    expect(result.appliedActions).toEqual(
      expected.map((id) => `configured_${id}`),
    );
    expect(host.configurations).toBe(expected.length);
    expect(host.skillDirectoryValidations).toEqual([expected, expected]);
    expect(host.doctorScopes.at(-1)).toEqual({
      clients: expected,
      providers: [],
      skill: true,
      skillClients: expected,
    });
    expect(host.hopperInstalls).toBe(0);
    expect(host.skillInstalls).toBe(0);
  });
});

describe("automatic client readiness and selection identity", () => {
  it.each([undefined, false])(
    "omits manual clients from automatic readiness while preserving detection (skill: %s)",
    async (installSkill) => {
      const host = new FakeSetupHost();
      host.clients = [
        {
          name: "grok_bot",
          registrationProfile: supportedClientRegistrationProfile("grok_bot"),
          configPath: "/grokbot",
          format: "unsupported",
        },
      ];
      const result = await runSetup(
        {
          ...options(true),
          allDetectedClients: true,
          ...(installSkill === undefined ? {} : { installSkill }),
        },
        host,
      );
      expect(result.status).toBe("ready");
      expect(result.doctor.scope.clients).toEqual([]);
      expect(result.nextStep).toMatchObject({
        action: "connect_client",
        message:
          "No AI agent can use REA yet. Setup did not find an AI agent it can connect on this computer. Run `npx rea-agents@latest setup` in a terminal to choose one, or name it, for example `npx rea-agents@latest setup --client claude_code`.",
      });
      expect(result.clientStates).toMatchObject([
        { client: { name: "grok_bot" }, detected: true },
      ]);
      expect(result.clients).toEqual({});
      expect(host.configurations).toBe(0);
    },
  );

  it.each([true, false])(
    "handles repeated clients once in first-selected order (dry run: %s)",
    async (dryRun) => {
      const host = new FakeSetupHost();
      host.hopper = "/Applications/Hopper";
      host.skill = "unchanged";
      host.clients = [
        setupClientAt("cursor", "/cursor.json"),
        {
          name: "codex",
          registrationProfile: supportedClientRegistrationProfile("codex"),
          configPath: "/codex.toml",
          format: "toml",
        },
      ];
      const inspected: string[] = [];
      const configured: string[] = [];
      const inspect = host.inspectClientConfiguration;
      const configure = host.configureClient;
      host.inspectClientConfiguration = (client) => {
        inspected.push(client.name);
        return inspect(client);
      };
      host.configureClient = (client, environment, command) => {
        configured.push(client.name);
        return configure(client, environment, command);
      };

      const result = await runSetup(
        {
          ...options(true),
          clientIds: ["codex", "cursor", "codex", "cursor"],
          installSkill: false,
          dryRun,
        },
        host,
      );

      expect(result.status).toBe(dryRun ? "planned" : "ready");
      expect(result.plannedActions.map(({ id }) => id)).toEqual([
        "configure_client:codex",
        "configure_client:cursor",
      ]);
      expect(inspected).toEqual(["codex", "cursor"]);
      expect(configured).toEqual(dryRun ? [] : ["codex", "cursor"]);
      expect(result.appliedActions).toEqual(
        dryRun ? [] : ["configured_codex", "configured_cursor"],
      );
      if (!dryRun) {
        expect(result.clients).toEqual({
          codex: { status: "configured" },
          cursor: { status: "configured" },
        });
        expect(host.doctorScopes.at(-1)?.clients).toEqual(["codex", "cursor"]);
      }
      expect(host.hopperInstalls).toBe(0);
      expect(host.skillInstalls).toBe(0);
    },
  );
});

describe("setup plan application", () => {
  it("returns a complete plan without mutation", async () => {
    const host = new FakeSetupHost();
    host.clients = [setupClientAt("cursor", "/cursor.json")];
    const result = await runSetup(
      { ...options(false), clientIds: ["cursor"] },
      host,
    );
    expect(result.status).toBe("needs_confirmation");
    expect(result.plannedActions.map(({ kind }) => kind)).toEqual([
      "configure_client",
      "install_skill",
    ]);
    expect(host.hopperInstalls).toBe(0);
    expect(host.configurations).toBe(0);
    expect(result.remediation).toBe(
      "Review the setup plan, then rerun interactively or with --yes.",
    );
  });

  it("reports ready after an accepted Linux plan installs healthy Hopper", async () => {
    const host = new FakeSetupHost("linux");
    host.distribution = createSupportedUbuntu();
    const result = await runSetup(
      { ...options(false), structured: false },
      host,
      () => Promise.resolve(true),
    );
    expect(result.status).toBe("ready");
    expect(result.appliedActions).toEqual([
      "installed_hopper",
      "installed_skill",
    ]);
    expect(host.hopperInstalls).toBe(1);
    expect(result.remediation).toBeUndefined();
  });

  it("requires first-run activation after installing Hopper on macOS", async () => {
    const host = new FakeSetupHost();
    const result = await runSetup(
      { ...options(false), structured: false },
      host,
      () => Promise.resolve(true),
    );
    expect(result.status).toBe("needs_human");
    expect(result.remediation).toContain("choose its demo mode");
  });

  it("declines an interactive plan without mutation", async () => {
    const host = new FakeSetupHost();
    const result = await runSetup(
      { ...options(false), structured: false },
      host,
      () => Promise.resolve(false),
    );
    expect(result.status).toBe("cancelled");
    expect(result.appliedActions).toEqual([]);
    expect(host.hopperInstalls).toBe(0);
    expect(host.doctorCalls).toBe(1);
  });

  it("completes an empty interactive selection without changes", async () => {
    const host = new FakeSetupHost();
    host.clients = [setupClientAt("codex", "/codex.toml")];

    const result = await runSetup(
      { ...options(false), structured: false },
      host,
      () => Promise.resolve({ approved: false, selectedActionIds: [] }),
    );

    expect(result.status).toBe("ready");
    expect(result.plannedActions).toEqual([]);
    expect(result.appliedActions).toEqual([]);
    expect(host.configurations).toBe(0);
    expect(host.skillInstalls).toBe(0);
    expect(host.hopperInstalls).toBe(0);
    expect(host.doctorCalls).toBe(2);
  });
});

describe("explicit setup authorization and dry runs", () => {
  it("requires the Hopper flag for unattended setup", async () => {
    const host = new FakeSetupHost();
    const result = await runSetup(options(true), host);
    expect(result.plannedActions).toEqual([]);
    expect(host.hopperInstalls).toBe(0);
    expect(result.appliedActions).toEqual([]);
  });

  it("returns an approved planning outcome for explicit dry runs", async () => {
    const host = new FakeSetupHost();
    host.hopper = "/Applications/Hopper";
    host.skill = "unchanged";
    host.clients = [setupClientAt("codex", "/codex.toml")];

    const result = await runSetup(
      { ...options(false), dryRun: true, clientIds: ["codex"] },
      host,
    );

    expect(result.status).toBe("planned");
    expect(result.plannedActions.map(({ id }) => id)).toEqual([
      "configure_client:codex",
    ]);
    expect(host.hopperInstalls).toBe(0);
    expect(host.configurations).toBe(0);
  });

  it("installs Hopper when unattended authorization is explicit", async () => {
    const host = new FakeSetupHost("linux");
    host.distribution = createSupportedUbuntu();
    const result = await runSetup(options(true, true), host);
    expect(result.appliedActions).toEqual(["installed_hopper"]);
    expect(host.hopperInstalls).toBe(1);
    expect(result.status).toBe("ready");
    expect(result.remediation).toBeUndefined();
  });

  it("records an installed Hopper when opening the app needs manual recovery", async () => {
    const host = new FakeSetupHost("darwin");
    host.installHopper = () =>
      Promise.resolve({
        status: "installed",
        launcherPath: "/Applications/Hopper.app/Contents/MacOS/hopper",
        warning:
          "Hopper was installed, but macOS could not open it. Open it manually.",
      });

    const result = await runSetup(options(true, true), host);

    expect(result).toMatchObject({
      status: "needs_human",
      appliedActions: ["installed_hopper"],
      remediation: expect.stringContaining("Open it manually"),
    });
  });
});

describe("setup without a selected agent", () => {
  const detectedHost = () => {
    const host = new FakeSetupHost();
    host.hopper = "/Applications/Hopper";
    host.clients = [
      setupClientAt("claude_code", "/claude.json"),
      setupClientAt("cursor", "/cursor.json"),
    ];
    return host;
  };
  const cursorRegistration = {
    client: "cursor",
    config_path: "/cursor.json",
    command_identity: "owned",
    command: ["rea", "mcp"],
  } as const;

  it("lets a terminal user choose an agent without the bundled skill", async () => {
    const host = detectedHost();
    const result = await runSetup(
      { ...options(false), structured: false, installSkill: false },
      host,
      async (actions, context) => {
        if (context?.stage === "select") {
          expect(actions).toEqual([]);
          return {
            approved: false,
            selectedActionIds: ["configure_client:cursor"],
          };
        }
        expect(actions.map(({ id }) => id)).toEqual([
          "configure_client:cursor",
        ]);
        expect(host.configurations).toBe(0);
        return true;
      },
    );

    expect(result.appliedActions).toEqual(["configured_cursor"]);
    expect(result.status).toBe("ready");
    expect(host.configurations).toBe(1);
    expect(host.skillInstalls).toBe(0);
  });

  it.each([
    { mode: "no flags", flags: {}, status: "needs_confirmation" },
    {
      mode: "--yes",
      flags: { approved: true },
      status: "needs_confirmation",
    },
    { mode: "--dry-run", flags: { dryRun: true }, status: "planned" },
  ])(
    "plans the detected agents and asks which to connect ($mode)",
    async ({ flags, status }) => {
      const host = detectedHost();
      const result = await runSetup({ ...options(false), ...flags }, host);

      expect(result.status).toBe(status);
      expect(result.plannedActions.map(({ id }) => id)).toEqual(
        expect.arrayContaining([
          "configure_client:claude_code",
          "configure_client:cursor",
        ]),
      );
      expect(result.plannedActions.map(({ kind }) => kind)).toContain(
        "install_skill",
      );
      expect(result.nextStep).toBeUndefined();
      expect(result.remediation).toBe(
        "No AI agent was selected, so nothing was changed. Setup found Claude Code and Cursor on this computer. To connect them to REA, review this plan, then run `npx rea-agents@latest setup --client claude_code --client cursor --yes`. Leave out the `--client` option of any you do not want. An agent running setup for someone should show them the plan and ask first.",
      );
      expect(result.appliedActions).toEqual([]);
      expect(host.configurations).toBe(0);
      expect(host.skillInstalls).toBe(0);
      expect(host.hopperInstalls).toBe(0);
    },
  );

  it("keeps the options that shape the plan in the command to run", async () => {
    const host = detectedHost();
    const result = await runSetup(
      {
        ...options(true),
        installSkill: false,
        toolFamilies: "native, web",
        toolCatalogProfile: "full",
      },
      host,
    );

    expect(result.plannedActions.map(({ kind }) => kind)).not.toContain(
      "install_skill",
    );
    expect(result.remediation).toContain(
      "`npx rea-agents@latest setup --client claude_code --client cursor --skill=false --tool-families native,web --tool-catalog-profile full --yes`",
    );
  });

  it.each<ClientRegistrationStatus>([
    { ...cursorRegistration, state: "aligned", remediation: null },
    { ...cursorRegistration, state: "stale", remediation: "Refresh it." },
  ])(
    "refreshes only the existing registration when one is $state",
    async (registration) => {
      const host = detectedHost();
      host.productRegistrations = [registration];
      const result = await runSetup(options(true), host);

      expect(result.status).toBe("ready");
      expect(result.plannedActions.map(({ id }) => id)).not.toContain(
        "configure_client:claude_code",
      );
      expect(result.remediation).toBeUndefined();
    },
  );

  it("plans the other agents when one cannot be changed", async () => {
    const host = detectedHost();
    host.clientInspections.set("claude_code", {
      status: "invalid",
      remediation: "An administrator manages these servers.",
    });
    const result = await runSetup(
      { ...options(true), installSkill: false },
      host,
    );

    expect(result.status).toBe("needs_confirmation");
    expect(result.plannedActions.map(({ id }) => id)).toEqual([
      "configure_client:cursor",
    ]);
    expect(result.remediation).toContain(
      "run `npx rea-agents@latest setup --client cursor --skill=false --yes`",
    );
    expect(result.remediation).toContain(
      "Setup also found Claude Code, but the settings there need attention first. To see why, run `npx rea-agents@latest setup --client claude_code --skill=false --dry-run`.",
    );
    expect(host.configurations).toBe(0);
  });

  it.each([
    {
      selection: { clientIds: ["claude_code", "cursor"] },
      advice: "run the same command without `--client claude_code`.",
    },
    {
      selection: { allDetectedClients: true },
      advice:
        "run the same command without `--all-detected`, choosing agents with only `--client cursor`.",
    },
  ])(
    "stops for a selected agent it cannot change and says how to go on: $advice",
    async ({ selection, advice }) => {
      const host = detectedHost();
      host.clientInspections.set("claude_code", {
        status: "invalid",
        remediation: "The settings file has a mistake",
      });
      const result = await runSetup({ ...options(true), ...selection }, host);

      expect(result.status).toBe("needs_human");
      expect(result.remediation).toBe(
        `claude_code: The settings file has a mistake. Setup made no changes. To set up the other agents now, ${advice}`,
      );
      expect(host.configurations).toBe(0);
      expect(host.skillInstalls).toBe(0);
    },
  );

  it("names every selected agent it cannot change", async () => {
    const host = detectedHost();
    for (const name of ["claude_code", "cursor"])
      host.clientInspections.set(name, {
        status: "invalid",
        remediation: `Repair ${name}.`,
      });
    const result = await runSetup(
      { ...options(true), clientIds: ["claude_code", "cursor"] },
      host,
    );

    expect(result.remediation).toBe(
      "claude_code: Repair claude_code. cursor: Repair cursor. Setup made no changes.",
    );
  });

  it("leaves out every agent that shares a settings file it cannot read", async () => {
    const host = detectedHost();
    host.clients = [
      {
        ...setupClientAt("windsurf", "/shared.json"),
        registrationOwner: "devin",
      },
      setupClientAt("devin", "/shared.json"),
      setupClientAt("cursor", "/cursor.json"),
    ];
    host.clientInspections.set("windsurf", {
      status: "invalid",
      remediation: "Repair the shared file.",
    });
    const result = await runSetup(
      { ...options(true), clientIds: ["windsurf", "devin", "cursor"] },
      host,
    );

    expect(result.remediation).toBe(
      "windsurf and devin: Repair the shared file. Setup made no changes. To set up the other agents now, run the same command without `--client windsurf --client devin`.",
    );
  });

  it("says how to name an agent when none is found", async () => {
    const result = await runSetup(options(true), new FakeSetupHost());
    expect(result.status).toBe("needs_confirmation");
    expect(result.plannedActions).toEqual([]);
    expect(result.remediation).toBe(
      "No AI agent was selected, so nothing was changed. Setup did not find an AI agent it can connect on this computer. Run `npx rea-agents@latest setup` in a terminal to choose one, or name it, for example `npx rea-agents@latest setup --client claude_code`.",
    );
  });
});

describe("setup workflow lifecycle and provider planning", () => {
  it("reports append-only lifecycle progress for each selected action", async () => {
    const host = new FakeSetupHost();
    host.hopper = "/Applications/Hopper";
    host.clients = [
      {
        name: "codex",
        registrationProfile: supportedClientRegistrationProfile("codex"),
        displayName: "Codex",
        configPath: "/codex.toml",
      },
    ];
    host.productRegistrations = [
      {
        client: "codex",
        config_path: "/codex.toml",
        command_identity: "owned",
        command: ["rea", "mcp"],
        state: "aligned",
        remediation: null,
      },
    ];
    const progress: SetupProgressEvent[] = [];
    await runSetup(
      { ...options(true), onProgress: (event) => progress.push(event) },
      host,
    );
    expect(progress).toEqual([
      { actionId: "configure_client:codex", label: "Codex", state: "started" },
      {
        actionId: "configure_client:codex",
        label: "Codex",
        state: "completed",
      },
      {
        actionId: "install_skill",
        label: "REA reverse-engineering skill",
        state: "started",
      },
      {
        actionId: "install_skill",
        label: "REA reverse-engineering skill",
        state: "completed",
      },
    ]);
  });

  it("plans and propagates BYO Ghidra without installing software", async () => {
    const host = new FakeSetupHost("linux");
    host.distribution = createSupportedUbuntu();
    host.ghidra = "/opt/ghidra_12.1.4_PUBLIC";
    host.javaHome = "/usr/lib/jvm/jdk-21";
    host.doctorHealthy = true;
    host.skill = "unchanged";
    host.clients = [setupClientAt("cursor", "/cursor.json")];

    const plan = await runSetup(
      { ...options(false), clientIds: ["cursor"] },
      host,
    );
    expect(plan.plannedActions.map(({ kind }) => kind)).toEqual([
      "configure_client",
    ]);
    expect(plan.plannedActions[0]?.detail).toContain(
      "GHIDRA_INSTALL_DIR=/opt/ghidra_12.1.4_PUBLIC",
    );
    expect(plan.plannedActions[0]?.detail).toContain(
      "JAVA_HOME=/usr/lib/jvm/jdk-21",
    );
    expect(host.hopperInstalls).toBe(0);
    expect(host.configurations).toBe(0);

    const applied = await runSetup(
      { ...options(true), clientIds: ["cursor"] },
      host,
    );
    expect(applied.status).toBe("ready");
    expect(host.hopperInstalls).toBe(0);
    expect(host.configuredProviderEnvironments).toContainEqual({
      GHIDRA_INSTALL_DIR: "/opt/ghidra_12.1.4_PUBLIC",
      JAVA_HOME: "/usr/lib/jvm/jdk-21",
    });
  });

  it("reinstalls existing Hopper when explicitly requested", async () => {
    const host = new FakeSetupHost();
    host.hopper = "/Applications/Hopper";
    host.skill = "unchanged";
    host.clients = [setupClientAt("codex", "/codex.toml")];
    host.clientResults.set("codex", { status: "unchanged" });

    const result = await runSetup(
      { ...options(true, true), clientIds: ["codex"] },
      host,
    );

    expect(result.plannedActions.map(({ kind }) => kind)).toEqual([
      "install_hopper",
      "configure_client",
    ]);
    expect(result.appliedActions).toEqual(["installed_hopper"]);
    expect(host.hopperInstalls).toBe(1);
    expect(host.hopperReplaceRequests).toEqual([true]);
    expect(host.configurations).toBe(0);
    expect(host.checkedHopperPaths).toEqual(["/manual/Hopper"]);
  });

  it("does not write a file when Grok Bot is selected", async () => {
    const host = new FakeSetupHost();
    host.doctorHealthy = true;
    host.skill = "unchanged";
    host.clients = [
      {
        name: "grok_bot",
        registrationProfile: supportedClientRegistrationProfile("grok_bot"),
        displayName: "Grok Bot",
        configPath: "/home/user/.grokbot",
        format: "unsupported",
      },
    ];

    const planned = await runSetup(
      { ...options(true), clientIds: ["grok_bot"], dryRun: true },
      host,
    );
    expect(planned.status).toBe("planned");
    expect(planned.plannedActions).toEqual([]);
    expect(planned.remediation).toContain("hosted computer");
    expect(host.configurations).toBe(0);

    const applied = await runSetup(
      { ...options(true), clientIds: ["grok_bot"] },
      host,
    );
    expect(applied.status).toBe("needs_human");
    expect(applied.appliedActions).toEqual([]);
    expect(applied.remediation).toContain("hosted computer");
    expect(host.configurations).toBe(0);
  });
});

it("records verified skill installation while its staging cleanup remains incomplete", async () => {
  const host = new FakeSetupHost();
  host.hopper = "/Applications/Hopper";
  host.installSkill = async () =>
    err(
      new SetupSkillInstallError({
        path: "/fixture/home/.agents/skills/reverse-engineer-anything/SKILL.md",
        stage: "readback",
        reason: "Skill publication cleanup incomplete",
        completed: true,
        rollbackFailures: [
          { path: "/fixture/staging", reason: "close failed" },
        ],
        recoveryBackupPaths: [],
        cause: new Error("close failed"),
      }),
    );
  const result = await runSetup(
    { ...options(true), clientIds: [], installSkill: true },
    host,
  );
  expect(result).toMatchObject({
    status: "needs_human",
    code: "skill_install_failed",
    appliedActions: ["installed_skill"],
  });
  expect(result.remediation).toContain("close failed");
});

describe("manual registration approval", () => {
  it.each([true, false])(
    "discloses manual registration before any write (apply: %s)",
    async (approved) => {
      const host = new FakeSetupHost();
      host.hopper = "/fixture/Hopper";
      host.doctorHealthy = true;
      host.clients = [
        {
          name: "grok_bot",
          displayName: "Grok Bot",
          registrationProfile: supportedClientRegistrationProfile("grok_bot"),
          configPath: "/home/user/.grokbot",
          format: "unsupported",
        },
      ];
      const result = await runSetup(
        { ...options(false), clientIds: ["grok_bot"], structured: false },
        host,
        async (actions, context) => {
          expect(context?.stage).toBe("confirm");
          expect(context).toHaveProperty(
            "remediation",
            manualRegistrationRemediation("grok_bot"),
          );
          expect(actions.map(({ kind }) => kind)).toEqual(["install_skill"]);
          expect(host.skillInstalls).toBe(0);
          expect(host.configurations).toBe(0);
          return approved;
        },
      );
      expect(result.status).toBe(approved ? "needs_human" : "cancelled");
      expect(host.skillInstalls).toBe(approved ? 1 : 0);
      expect(host.configurations).toBe(0);
    },
  );
});
