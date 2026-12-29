import { expect, it, vi } from "vitest";
import {
  runUninstall,
  type UninstallClient,
  type UninstallHost,
} from "./Uninstall.js";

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

it.each([true, false])(
  "asks with the removal plan before changing anything: approved=%s",
  async (approved) => {
    const planned = {
      name: "fixture",
      configPath: "/fixture/config.json",
    } as UninstallClient;
    const unplanned = {
      name: "late",
      configPath: "/late/config.json",
    } as UninstallClient;
    const removeClient = vi.fn<UninstallHost["removeClient"]>(
      async (client) => ({
        name: client.name,
        status: "removed",
        detail: "Removed fixture registration.",
      }),
    );
    const removeSkill = vi.fn<UninstallHost["removeSkill"]>(async () => ({
      name: "skill",
      status: "removed",
      detail: "Removed fixture skill.",
    }));
    const purgeData = vi.fn<UninstallHost["purgeData"]>(async () => []);
    const plan = vi.fn<NonNullable<UninstallHost["plan"]>>(async () => ({
      lines: [
        "Remove the REA registration from Fixture settings (/fixture/config.json).",
      ],
      clients: [planned],
      removeSkill: true,
      purgeData: true,
    }));
    const confirm = vi.fn(async () => approved);
    const host: UninstallHost = {
      clients: async () => [planned, unplanned],
      inspectClient: async () => undefined,
      removeClient,
      removeSkill,
      purgeData,
      plan,
    };

    const result = await runUninstall(true, host, confirm);

    expect(plan).toHaveBeenCalledWith(true);
    expect(confirm).toHaveBeenCalledWith([
      "Remove the REA registration from Fixture settings (/fixture/config.json).",
    ]);
    if (approved) {
      expect(removeClient).toHaveBeenCalledOnce();
      expect(removeClient).toHaveBeenCalledWith(planned);
      expect(removeSkill).toHaveBeenCalledOnce();
      expect(purgeData).toHaveBeenCalledOnce();
    } else {
      expect(removeClient).not.toHaveBeenCalled();
      expect(removeSkill).not.toHaveBeenCalled();
      expect(purgeData).not.toHaveBeenCalled();
      expect(result.items).toContainEqual({
        name: "uninstall",
        status: "skipped",
        detail: "Cancelled. No REA registration, skill, or data was removed.",
      });
    }
  },
);
