import { join, win32 } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { skillDestinations } from "../../../src/application/SetupSkill.js";
import {
  supportedClients,
  type SupportedClientName,
} from "../../../src/application/SupportedClients.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";
import { jsonClientRegistrationContract } from "../../support/jsonClientRegistrationContract.js";

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

type Environment = Parameters<typeof supportedClients>[2];

const locate = (
  name: SupportedClientName,
  platform: NodeJS.Platform,
  environment: Environment,
) => {
  const home = platform === "win32" ? "C:\\Users\\a" : "/home/a";
  const client = supportedClients(home, platform, environment).find(
    (candidate) => candidate.name === name,
  );
  return {
    configPath: client?.configPath,
    markerPath: client?.markerPath,
    skills: skillDestinations(
      home,
      [name],
      environment ?? {},
      platform === "win32" ? platform : process.platform,
    ).map(({ path }) => path),
  };
};

const skillIn = (root: string) => [
  join(root, "skills", "reverse-engineer-anything"),
];

it.each([
  ["codebuddy", "/home/a/.codebuddy", "mcp.json"],
  ["workbuddy", "/home/a/.workbuddy", "mcp.json"],
  ["qoder", "/home/a/.qoder", "settings.json"],
  ["droid", "/home/a/.factory", "mcp.json"],
] as const)(
  "%s keeps its configuration and personal skills in %s",
  (name, root, filename) => {
    expect(locate(name, "linux", {})).toEqual({
      configPath: join(root, filename),
      markerPath: join(root),
      skills: skillIn(root),
    });
  },
);

it.each(["cline", "vibe"] as const)(
  "%s uses the shared personal skills",
  (name) => {
    expect(locate(name, "linux", {}).skills).toEqual(
      skillIn("/home/a/.agents"),
    );
  },
);

it.each([
  ["qoder", { QODER_CONFIG_DIR: "/opt/qoder" }, "/opt/qoder", "settings.json"],
  [
    "droid",
    { FACTORY_HOME_OVERRIDE: "/selected/home" },
    "/selected/home/.factory",
    "mcp.json",
  ],
] as const)(
  "%s moves configuration, discovery and skills to its override %j",
  (name, environment, root, filename) => {
    expect(locate(name, "linux", environment)).toEqual({
      configPath: join(root, filename),
      markerPath: join(root),
      skills: skillIn(root),
    });
    const empty = Object.fromEntries(
      Object.keys(environment).map((key) => [key, ""]),
    );
    expect(locate(name, "linux", empty)).toEqual(locate(name, "linux", {}));
  },
);

it.each([
  ["linux", {}, "/home/a/.config/Trae/User"],
  ["linux", { XDG_CONFIG_HOME: "/xdg" }, "/xdg/Trae/User"],
  ["darwin", {}, "/home/a/Library/Application Support/Trae/User"],
  [
    "win32",
    { APPDATA: "C:\\Users\\a\\AppData\\Roaming" },
    "C:\\Users\\a\\AppData\\Roaming\\Trae\\User",
  ],
] as const)(
  "trae uses its editor directory on %s with %j",
  (platform, environment, root) => {
    const path = platform === "win32" ? win32 : { join };
    expect(locate("trae", platform, environment)).toEqual({
      configPath: path.join(root, "mcp.json"),
      markerPath: path.join(root),
      skills: [
        platform === "win32"
          ? "C:\\Users\\a\\.trae\\skills\\reverse-engineer-anything"
          : join("/home/a", ".trae", "skills", "reverse-engineer-anything"),
      ],
    });
  },
);

jsonClientRegistrationContract({
  clientName: "codebuddy",
  displayName: "CodeBuddy",
  directory: ".codebuddy",
  filename: "mcp.json",
  initialSettings: {},
  settingsWithoutServers: { unrelated: { setting: true } },
});

jsonClientRegistrationContract({
  clientName: "workbuddy",
  displayName: "WorkBuddy",
  directory: ".workbuddy",
  filename: "mcp.json",
  initialSettings: {},
  settingsWithoutServers: { unrelated: { setting: true } },
});

jsonClientRegistrationContract({
  clientName: "trae",
  displayName: "Trae",
  resolveLocation: (home, platform) => {
    const markerPath =
      platform === "darwin"
        ? join(home, "Library", "Application Support", "Trae", "User")
        : platform === "win32"
          ? join(home, "AppData", "Roaming", "Trae", "User")
          : join(home, ".config", "Trae", "User");
    return { markerPath, configPath: join(markerPath, "mcp.json") };
  },
  initialSettings: {},
  settingsWithoutServers: { unrelated: { setting: true } },
});

jsonClientRegistrationContract({
  clientName: "qoder",
  displayName: "Qoder",
  directory: ".qoder",
  filename: "settings.json",
  initialSettings: { model: { name: "qoder-model" } },
  settingsWithoutServers: { general: { vimMode: false } },
});

jsonClientRegistrationContract({
  clientName: "droid",
  displayName: "Factory Droid",
  directory: ".factory",
  filename: "mcp.json",
  initialSettings: {
    persistentPermissions: {
      servers: { other: { approvedAt: "2026-01-01T00:00:00.000Z" } },
    },
  },
  settingsWithoutServers: { persistentPermissions: { servers: {} } },
  unrelatedServer: {
    type: "stdio",
    command: "other",
    args: [],
    disabled: false,
  },
});
