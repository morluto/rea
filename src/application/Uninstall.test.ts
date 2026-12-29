import { expect, it, vi } from "vitest";
import { runUninstall, type UninstallHost } from "./Uninstall.js";
import { supportedClientRegistrationProfile } from "../../tests/fixtures/clientRegistrationProfile.js";

it.each(["failed", "removed", "retained", "skipped"] as const)(
  "honors managed-skill removal status before purging data: %s",
  async (status) => {
    const purgeData = vi.fn<UninstallHost["purgeData"]>(async () => [
      { name: "cache", status: "removed", detail: "Removed fixture cache." },
    ]);
    const close = vi.fn<NonNullable<UninstallHost["close"]>>(
      async () => undefined,
    );
    const host: UninstallHost = {
      clients: async () => [],
      inspectClient: async () => undefined,
      plannedRemovals: () => ({ clients: [], skills: [] }),
      removeClient: async () => ({
        name: "client",
        status: "skipped",
        detail: "Absent.",
      }),
      removeSkill: async () => ({
        name: "skill",
        status,
        detail: "Fixture skill outcome.",
      }),
      purgeData,
      close,
    };

    const result = await runUninstall(true, host);

    expect(close).toHaveBeenCalledOnce();
    expect(result.status).toBe(status === "failed" ? "failed" : "complete");
    expect(result.items).toContainEqual({
      name: "skill",
      status,
      detail: "Fixture skill outcome.",
    });
    if (status === "failed") {
      expect(purgeData).not.toHaveBeenCalled();
      expect(result.items).toContainEqual(
        expect.objectContaining({ name: "uninstall", status: "skipped" }),
      );
      expect(result.items.some(({ name }) => name === "cache")).toBe(false);
    } else {
      expect(purgeData).toHaveBeenCalledOnce();
      expect(result.items).toContainEqual({
        name: "cache",
        status: "removed",
        detail: "Removed fixture cache.",
      });
    }
  },
);

it.each([
  { approved: true, status: "complete", calls: 1 },
  { approved: false, status: "cancelled", calls: 0 },
])(
  "asks with the planned removals before it changes anything ($status)",
  async ({ approved, status, calls }) => {
    const client = {
      name: "codex",
      registrationProfile: supportedClientRegistrationProfile("codex"),
      configPath: "/codex.toml",
    };
    const removeClient = vi.fn(async () => ({
      name: "codex",
      status: "removed" as const,
      detail: "Removed.",
    }));
    const removeSkill = vi.fn(async () => ({
      name: "skill",
      status: "removed" as const,
      detail: "Removed.",
    }));
    const purgeData = vi.fn(async () => []);
    const approve = vi.fn(async () => {
      expect(removeClient).not.toHaveBeenCalled();
      return approved;
    });

    const result = await runUninstall(
      true,
      {
        clients: async () => [client],
        inspectClient: async () => undefined,
        plannedRemovals: (clients) => ({ clients, skills: ["/skill"] }),
        removeClient,
        removeSkill,
        purgeData,
      },
      approve,
    );

    expect(approve).toHaveBeenCalledWith({
      clients: [client],
      skills: ["/skill"],
      purgeData: true,
    });
    expect(result.status).toBe(status);
    for (const removal of [removeClient, removeSkill, purgeData])
      expect(removal).toHaveBeenCalledTimes(calls);
  },
);

it("removes nothing when more settings appear while it waits for approval", async () => {
  const client = (name: "codex" | "cursor") => ({
    name,
    registrationProfile: supportedClientRegistrationProfile(name),
    configPath: `/${name}.json`,
  });
  const clients = [client("codex"), client("cursor")];
  const owned = new Set<string>(["codex"]);
  const remove = vi.fn(async () => ({
    name: "any",
    status: "removed" as const,
    detail: "Removed.",
  }));

  const result = await runUninstall(
    false,
    {
      clients: async () => clients,
      inspectClient: async () => undefined,
      plannedRemovals: (all) => ({
        clients: all.filter(({ name }) => owned.has(name)),
        skills: [],
      }),
      removeClient: remove,
      removeSkill: remove,
      purgeData: async () => [],
    },
    async () => {
      owned.add("cursor");
      return true;
    },
  );

  expect(remove).not.toHaveBeenCalled();
  expect(result.status).toBe("failed");
  expect(result.items).toContainEqual(
    expect.objectContaining({
      name: "approval",
      detail: expect.stringContaining("Run uninstall again"),
    }),
  );
});
