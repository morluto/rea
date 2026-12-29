import { describe, expect, it } from "vitest";

import { supportedClientRegistrationProfile } from "../../tests/fixtures/clientRegistrationProfile.js";
import type { UninstallResult } from "../application/Uninstall.js";
import {
  uninstallPlanLines,
  uninstallSummary,
} from "./interactiveUninstall.js";

const items: UninstallResult["items"] = [
  {
    name: "codex",
    status: "removed",
    detail: "Removed registration from /codex.toml.",
    configuration_path: "/codex.toml",
  },
  {
    name: "cursor",
    status: "skipped",
    detail: "Configuration does not exist.",
    configuration_path: "/cursor.json",
  },
  { name: "skill", status: "removed", detail: "shared: removed" },
  { name: "analysis_engine", status: "retained", detail: "Not owned." },
];

describe("uninstall text for a person", () => {
  it("lists every file, guide and saved state it will remove", () => {
    expect(
      uninstallPlanLines({
        clients: [
          {
            name: "devin",
            registrationProfile: supportedClientRegistrationProfile("devin"),
            configPath: "/shared.json",
            sharedWith: ["windsurf"],
          },
        ],
        skills: ["/skills/rea"],
        purgeData: true,
      }),
    ).toEqual([
      "REA from Devin and Windsurf (changes /shared.json, a backup is kept next to it)",
      "REA's guide for AI agents (/skills/rea)",
      "REA's caches and saved state",
    ]);
  });

  it("reports only what changed", () => {
    const text = uninstallSummary(
      { status: "complete", items },
      { globalCommand: false },
    );

    expect(text).toBe(
      [
        "✓  Removed REA from Codex.",
        "✓  Removed REA's guide for AI agents.",
        "",
        "Next: restart your AI agents so they stop using REA.",
        "",
      ].join("\n"),
    );
  });

  it("names the copies of the guide it kept", () => {
    const text = uninstallSummary(
      {
        status: "complete",
        items: [
          {
            name: "skill",
            status: "removed",
            detail: "Both.",
            actions: [
              { status: "removed", detail: "shared (/a): removed (Done.)" },
              { status: "retained", detail: "codex (/b): retained (A link.)" },
            ],
          },
        ],
      },
      { globalCommand: false },
    );

    expect(text).toContain("Removed REA's guide for AI agents.");
    expect(text).toContain("Kept another copy: codex (/b): retained (A link.)");
    expect(text).not.toContain("shared (/a)");
  });

  it("names the settings it kept for the same agent", () => {
    const text = uninstallSummary(
      {
        status: "complete",
        items: [
          {
            name: "opencode",
            status: "removed",
            detail: "Both.",
            actions: [
              {
                status: "removed",
                detail: "Removed.",
                configuration_path: "/one.json",
              },
              {
                status: "retained",
                detail: "Not REA-owned.",
                configuration_path: "/two.json",
              },
            ],
          },
        ],
      },
      { globalCommand: false },
    );

    expect(text).toContain("Removed REA from OpenCode.");
    expect(text).toContain("Kept the settings in /two.json: Not REA-owned.");
  });

  it.each(["complete", "failed"] as const)(
    "asks for a restart after removals in several files (%s)",
    (status) => {
      const removed = { status: "removed", detail: "Removed." } as const;
      const text = uninstallSummary(
        {
          status,
          items: [
            {
              name: "opencode",
              ...removed,
              actions: [
                { ...removed, configuration_path: "/one.json" },
                { ...removed, configuration_path: "/two.json" },
              ],
            },
          ],
        },
        { globalCommand: false },
      );

      expect(text).toContain("Removed REA from OpenCode.");
      expect(text).toContain("Next: restart your AI agents");
    },
  );

  it("says how to remove an installed command", () => {
    expect(
      uninstallSummary({ status: "complete", items }, { globalCommand: true }),
    ).toContain("`npm uninstall --global rea-agents`");
  });

  it("keeps a project removal to that project", () => {
    const text = uninstallSummary(
      { status: "complete", items: [] },
      { globalCommand: true, project: "/work/app" },
    );

    expect(text).toContain("found in /work/app. Nothing was removed.");
    expect(text).not.toContain("npm uninstall");
  });

  it("names what needs attention after a failure", () => {
    const text = uninstallSummary(
      {
        status: "failed",
        items: [
          { name: "cursor", status: "failed", detail: "Line 3 is broken." },
          { name: "uninstall", status: "skipped", detail: "Nothing changed." },
        ],
      },
      { globalCommand: true },
    );

    expect(text).toContain("Cursor needs attention: Line 3 is broken.");
    expect(text).toContain("Nothing changed.");
    expect(text).not.toContain("npm uninstall");
  });

  it("says that nothing changed after a no", () => {
    expect(
      uninstallSummary(
        { status: "cancelled", items: [] },
        { globalCommand: true },
      ),
    ).toBe("Uninstall cancelled. Nothing was changed.\n");
  });
});
