import { describe, expect, it } from "vitest";
import { elevatedSetupNotice } from "./SetupHost.js";

const notice = (
  environment: NodeJS.ProcessEnv,
  userId: number | undefined,
): string | undefined =>
  elevatedSetupNotice(environment, userId, "/root", "npx rea-agents@latest");

describe("elevated setup notice", () => {
  it("names the person whose agents stay unchanged", () => {
    expect(notice({ SUDO_USER: "alex" }, 0)).toBe(
      "Setup was started with sudo, so it runs as the administrator account (root) and uses the agent settings in /root. The agents you use as alex may not get REA, or may not be able to change their settings afterwards. To set up your own agents, run `npx rea-agents@latest setup` without sudo.",
    );
  });

  it.each([
    ["a normal user", { SUDO_USER: "alex" }, 1000],
    ["a system without user IDs", { SUDO_USER: "alex" }, undefined],
    ["root without sudo", {}, 0],
    ["root using sudo", { SUDO_USER: "root" }, 0],
  ])("stays quiet for %s", (_name, environment, userId) => {
    expect(notice(environment, userId)).toBeUndefined();
  });
});
