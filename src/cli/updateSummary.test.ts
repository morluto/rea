import { describe, expect, it } from "vitest";

import type { UpdateResult } from "../application/Update.js";
import type { IntegrationMaintenance } from "../application/UpdateMaintenance.js";
import { updateSummary } from "./updateSummary.js";

const summary = (result: UpdateResult): string =>
  updateSummary(result, { invocation: "rea", platform: "linux" });

const updated = (maintenance: IntegrationMaintenance): UpdateResult => ({
  status: "updated",
  previousVersion: "7.1.0",
  latestVersion: "7.2.0",
  installedVersion: "7.2.0",
  installMethod: "npm",
  command: ["npm", "install", "--global", "rea-agents@7.2.0"],
  maintenance,
  optionalProviderReadiness: [
    {
      provider: "frida",
      scope: "native-module",
      status: "unavailable",
      reason: "module-load-failed",
      detail: "Error: Cannot find module frida_binding.node",
      remediation: "Frida could not load.",
    },
  ],
  remediation: "REA is updated.",
});

describe("update summary for a person", () => {
  it("does not make an optional tool look like a failed update", () => {
    const text = summary(updated({ status: "current", plannedActions: [] }));

    expect(text).toMatch(/^✓  REA was updated from 7\.1\.0 to 7\.2\.0\./u);
    expect(text).toContain("Optional: Frida");
    expect(text).toContain("REA works without it.");
    expect(text).not.toContain("frida_binding.node");
    expect(text).toContain("Next: restart your AI agents");
  });

  it("gives the command that refreshes connected agents", () => {
    const text = summary(
      updated({
        status: "planned",
        scope: { clients: ["codex"], skill: false },
        command: ["/home/a b/rea", "setup", "--client", "codex"],
        plannedActions: [],
      }),
    );

    expect(text).toContain("'/home/a b/rea' setup --client codex");
  });

  it("gives a command PowerShell can run when the path has spaces", () => {
    const text = updateSummary(
      updated({
        status: "planned",
        scope: { clients: ["codex"], skill: false },
        command: ["C:\\Program Files\\nodejs\\node.exe", "rea.mjs", "setup"],
        plannedActions: [],
      }),
      { invocation: "rea", platform: "win32" },
    );

    expect(text).toContain(
      "& 'C:\\Program Files\\nodejs\\node.exe' rea.mjs setup",
    );
  });

  it("names agents that the update could not refresh", () => {
    const text = summary(
      updated({
        status: "current",
        plannedActions: [],
        unresolved: [
          {
            client: "cursor",
            config_path: "/cursor.json",
            state: "invalid",
            remediation: "Repair /cursor.json.",
          },
        ],
      }),
    );

    expect(text).toContain(
      "Cursor still needs attention: Repair /cursor.json.",
    );
  });

  it.each([
    ["version-check", "REA was not updated."],
    ["verification", "REA couldn't confirm that the update worked."],
  ] as const)("says what happened after a %s failure", (reason, heading) => {
    const text = summary({
      status: "failed",
      currentVersion: "7.1.0",
      latestVersion: null,
      reason,
      remediation: "Check the network, then rerun rea update.",
    });

    expect(text).toContain(heading);
    expect(text).toContain("Check the network, then rerun rea update.");
  });

  it("says when nothing needs to change", () => {
    expect(
      summary({
        status: "current",
        currentVersion: "7.2.0",
        latestVersion: "7.2.0",
        installMethod: "npm",
      }),
    ).toBe("✓  REA 7.2.0 is up to date.\n");
  });
});
