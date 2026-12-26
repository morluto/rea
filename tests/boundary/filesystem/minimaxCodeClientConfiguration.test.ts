import { posix, win32 } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { skillDestinations } from "../../../src/application/SetupSkill.js";
import { supportedClients } from "../../../src/application/SupportedClients.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";

import { jsonClientRegistrationContract } from "../../support/jsonClientRegistrationContract.js";

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const minimaxCodePath = (
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: Parameters<typeof supportedClients>[2] = {},
) =>
  supportedClients(home, platform, env).find(
    ({ name }) => name === "minimax_code",
  );

describe("MiniMax Code configuration paths", () => {
  it("resolves the global mcp.json under the home root", () => {
    expect(minimaxCodePath("/home/a", "linux")?.configPath).toBe(
      posix.join("/home/a", ".minimax", "mcp.json"),
    );
    expect(minimaxCodePath("/Users/a", "darwin")?.markerPath).toBe(
      posix.join("/Users/a", ".minimax"),
    );
    expect(minimaxCodePath("C:\\Users\\a", "win32")?.configPath).toBe(
      win32.join("C:\\Users\\a", ".minimax", "mcp.json"),
    );
  });

  it("resolves the registration format as the plain mcpServers JSON dialect", () => {
    expect(minimaxCodePath("/home/a", "linux")?.format).toBe("json");
  });

  it("honors MINIMAX_DATA_DIR before MAVIS_DATA_DIR and the home default", () => {
    const both = { MINIMAX_DATA_DIR: "/data/mm", MAVIS_DATA_DIR: "/data/mv" };
    expect(minimaxCodePath("/home/a", "linux", both)?.configPath).toBe(
      posix.join("/data/mm", "mcp.json"),
    );
    expect(minimaxCodePath("/home/a", "linux", both)?.markerPath).toBe(
      "/data/mm",
    );
    expect(
      minimaxCodePath("/home/a", "linux", { MAVIS_DATA_DIR: "/data/mv" })
        ?.configPath,
    ).toBe(posix.join("/data/mv", "mcp.json"));
    expect(
      minimaxCodePath("/home/a", "linux", {
        MINIMAX_DATA_DIR: "  ",
        MAVIS_DATA_DIR: "/data/mv",
      })?.configPath,
    ).toBe(posix.join("/data/mv", "mcp.json"));
    expect(
      skillDestinations("/home/a", ["minimax_code"], both, "linux").map(
        ({ path }) => path,
      ),
    ).toEqual([posix.join("/data/mm", "skills", "reverse-engineer-anything")]);
  });

  it("resolves the personal skills directory under the home root", () => {
    expect(
      skillDestinations("/home/a", ["minimax_code"], {}, "linux").map(
        ({ path }) => path,
      ),
    ).toEqual([
      posix.join("/home/a", ".minimax", "skills", "reverse-engineer-anything"),
    ]);
    expect(
      skillDestinations("C:\\Users\\a", ["minimax_code"], {}, "win32").map(
        ({ path }) => path,
      ),
    ).toEqual([
      win32.join(
        "C:\\Users\\a",
        ".minimax",
        "skills",
        "reverse-engineer-anything",
      ),
    ]);
  });
});

jsonClientRegistrationContract({
  clientName: "minimax_code",
  displayName: "MiniMax Code",
  directory: ".minimax",
  filename: "mcp.json",
  initialSettings: {},
  settingsWithoutServers: { unrelated: { setting: true } },
});
