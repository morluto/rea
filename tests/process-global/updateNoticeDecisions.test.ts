import { createHash } from "node:crypto";
import childProcess, { ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  afterEach,
  beforeEach,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";

import {
  availableUpdate,
  refreshUpdateCache,
  UPDATE_CHECK_FLAG,
  type UpdateEnvironment,
} from "../../src/cli/updateNotice.js";
import { PRODUCT_IDENTITY } from "../../src/identity.js";
import { snapshotEnvironment } from "../../src/process/snapshotEnvironment.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

const registryKey = createHash("sha256")
  .update("https://registry.npmjs.org/")
  .digest("hex");
const DAY_MS = 24 * 60 * 60 * 1_000;
const SCRIPT = resolve("scripts/rea.mjs");
const argv = process.argv;
let spawn: MockInstance<typeof childProcess.spawn>;

beforeEach(() => {
  process.argv = [process.execPath, SCRIPT];
  spawn = vi
    .spyOn(childProcess, "spawn")
    .mockImplementation(() => new ChildProcess());
  syncBuiltinESMExports();
});

afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

const cachePath = (root: string) =>
  join(
    root,
    "incur",
    "updates",
    `${encodeURIComponent(PRODUCT_IDENTITY.packageName)}.json`,
  );

interface Decision {
  readonly update: ReturnType<typeof availableUpdate>;
  readonly refreshes: number;
  readonly cache: string | undefined;
}

const decide = async ({
  current,
  cache,
  variables = {},
  platform = "linux",
}: {
  readonly current: string;
  readonly cache?: string | Readonly<Record<string, unknown>>;
  readonly variables?: Readonly<Record<string, string>>;
  readonly platform?: NodeJS.Platform;
}): Promise<Decision> => {
  const root = await createTestTempDirectory("rea-update-notice-decision-");
  const file = cachePath(root);
  if (cache !== undefined) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      typeof cache === "string" ? cache : JSON.stringify(cache),
    );
  }
  const environment: UpdateEnvironment = {
    variables: snapshotEnvironment(
      { XDG_CACHE_HOME: root, HOME: join(root, "home"), ...variables },
      platform,
    ),
    platform,
  };
  const update = availableUpdate("rea", current, environment);
  return {
    update,
    refreshes: spawn.mock.calls.length,
    cache: await readFile(file, "utf8").catch(() => undefined),
  };
};

const fresh = () => Date.now() - 60_000;

it("announces a newer cached release without refreshing a fresh cache", async () => {
  const cache = { registryKey, checkedAt: fresh(), latest: "7.1.0" };
  const decision = await decide({ current: "7.0.0", cache });
  expect(decision).toEqual({
    update: {
      name: PRODUCT_IDENTITY.packageName,
      current: "7.0.0",
      latest: "7.1.0",
    },
    refreshes: 0,
    cache: JSON.stringify(cache),
  });
});

it.each(["npm_config_registry", "NPM_CONFIG_REGISTRY", "Npm_Config_Registry"])(
  "refreshes a fresh notice from another registry in %s without advertising its version",
  async (variable) => {
    const current = "7.0.0";
    const mirror = "https://registry.example.org/team";
    const decision = await decide({
      current,
      cache: { registryKey, checkedAt: fresh(), latest: "7.1.0" },
      variables: { [variable]: mirror },
    });
    expect(decision.update).toBeUndefined();
    expect(decision.refreshes).toBe(1);
    expect(decision.cache).not.toContain("registry.example.org");

    const cache = {
      ...(JSON.parse(decision.cache!) as Record<string, unknown>),
      latest: "7.0.1",
    };
    spawn.mockClear();
    const same = await decide({
      current,
      cache,
      variables: { npm_config_registry: mirror + "/" },
    });
    expect(same.update?.latest).toBe("7.0.1");
    expect(same.refreshes).toBe(0);
    for (const registry of [
      "https://registry.example.org/other",
      "https://registry.npmjs.org/",
    ]) {
      spawn.mockClear();
      const next = await decide({
        current,
        cache,
        variables: { npm_config_registry: registry },
      });
      expect(next.update).toBeUndefined();
      expect(next.refreshes).toBe(1);
    }
  },
);

it.each([
  ["the running version", "7.1.0", "7.1.0"],
  ["an older release", "7.0.9", "7.1.0"],
  ["a prerelease of the running version", "7.1.0-rc.2", "7.1.0"],
  ["the running version with other build metadata", "7.1.0+build.9", "7.1.0"],
  ["a dist-tag that is not a version", "next", "7.1.0"],
])("stays silent when the cache holds %s", async (_label, latest, current) => {
  const decision = await decide({
    current,
    cache: { registryKey, checkedAt: fresh(), latest },
  });
  expect(decision.update).toBeUndefined();
  expect(decision.refreshes).toBe(0);
});

it.each([
  ["NO_UPDATE_NOTIFIER is set", { NO_UPDATE_NOTIFIER: "1" }],
  ["npm's update notifier is off", { npm_config_update_notifier: "false" }],
  ["npm's uppercase setting is off", { NPM_CONFIG_UPDATE_NOTIFIER: "false" }],
  ["npm's mixed-case setting is off", { Npm_Config_Update_Notifier: "false" }],
  [
    "npm's hyphenated setting is off",
    { "npm_config_update-notifier": "false" },
  ],
  [
    "the last nonempty npm setting disables notices",
    {
      npm_config_update_notifier: "true",
      NPM_CONFIG_UPDATE_NOTIFIER: " false ",
      Npm_Config_Update_Notifier: "",
    },
  ],
  ["CI is true", { CI: "true" }],
  ["CI is 1", { CI: "1" }],
])("neither announces nor refreshes when %s", async (_label, variables) => {
  const stale = {
    registryKey,
    checkedAt: Date.now() - 2 * DAY_MS,
    latest: "999.0.0",
  };
  const decision = await decide({
    current: "7.0.0",
    cache: stale,
    variables,
  });
  expect(decision).toEqual({
    update: undefined,
    refreshes: 0,
    cache: JSON.stringify(stale),
  });
  const missing = await decide({ current: "7.0.0", variables });
  expect(missing).toEqual({
    update: undefined,
    refreshes: 0,
    cache: undefined,
  });
});

it.each([
  ["CI is false", { CI: "false" }],
  ["NO_UPDATE_NOTIFIER is empty", { NO_UPDATE_NOTIFIER: "" }],
  ["npm's update notifier is on", { npm_config_update_notifier: "true" }],
  [
    "the last nonempty npm setting enables notices",
    { npm_config_update_notifier: "false", NPM_CONFIG_UPDATE_NOTIFIER: "true" },
  ],
  [
    "only lowercase no_update_notifier is set on POSIX",
    { no_update_notifier: "1" },
  ],
])("still announces when %s", async (_label, variables) => {
  const decision = await decide({
    current: "7.0.0",
    cache: { registryKey, checkedAt: fresh(), latest: "7.1.0" },
    variables,
  });
  expect(decision.update?.latest).toBe("7.1.0");
});

it("honors npm's lowercase notifier setting from a Windows environment snapshot", async () => {
  const cache = { registryKey, checkedAt: fresh(), latest: "7.1.0" };
  expect(
    (
      await decide({
        current: "7.0.0",
        cache,
        variables: { npm_config_update_notifier: "false" },
        platform: "win32",
      })
    ).update,
  ).toBeUndefined();
  expect(
    (await decide({ current: "7.0.0", cache, platform: "win32" })).update
      ?.latest,
  ).toBe("7.1.0");
});

it("reads cached notices without scheduling or recording an offline refresh", async () => {
  const cache = {
    registryKey,
    checkedAt: Date.now() - DAY_MS,
    latest: "7.1.0",
  };
  const variables = { npm_config_offline: "true" };
  const stale = await decide({ current: "7.0.0", cache, variables });
  expect(stale.update?.latest).toBe("7.1.0");
  expect(stale.refreshes).toBe(0);
  expect(stale.cache).toBe(JSON.stringify(cache));
  const missing = await decide({ current: "7.0.0", variables });
  expect(missing.refreshes).toBe(0);
  expect(missing.cache).toBeUndefined();
});

it("allows an online refresh when npm only prefers offline access", async () => {
  const decision = await decide({
    current: "7.0.0",
    variables: {
      npm_config_offline: "false",
      npm_config_prefer_offline: "true",
    },
  });
  expect(decision.refreshes).toBe(1);
});

it("skips registry access in an offline update child", async () => {
  const root = await createTestTempDirectory("rea-offline-update-");
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ "dist-tags": { latest: "7.1.0" } }));
  await refreshUpdateCache("rea", "7.0.0", {
    platform: "linux",
    variables: { XDG_CACHE_HOME: root, NPM_CONFIG_OFFLINE: "true" },
  });
  expect(fetch).not.toHaveBeenCalled();
  await expect(readFile(cachePath(root))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("announces a stale cached release while refreshing it once in a detached child", async () => {
  const before = Date.now();
  const decision = await decide({
    current: "7.0.0",
    cache: { registryKey, checkedAt: before - DAY_MS, latest: "7.1.0" },
  });
  expect(decision.update?.latest).toBe("7.1.0");
  expect(decision.refreshes).toBe(1);
  const [executable, args, options] = spawn.mock.calls[0]!;
  expect(executable).toBe(process.execPath);
  expect(args?.slice(-2)).toEqual([SCRIPT, UPDATE_CHECK_FLAG]);
  expect(options).toMatchObject({ detached: true, stdio: "ignore" });
  const written = JSON.parse(decision.cache!) as {
    readonly checkedAt: number;
    readonly latest: string;
  };
  expect(written.latest).toBe("7.1.0");
  expect(written.checkedAt).toBeGreaterThanOrEqual(before);
});

it("refreshes a cache exactly one day old but not one a millisecond younger", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const now = Date.now();
    vi.setSystemTime(now);
    const exact = await decide({
      current: "7.0.0",
      cache: { registryKey, checkedAt: now - DAY_MS, latest: "7.0.0" },
    });
    expect(exact.refreshes).toBe(1);
    spawn.mockClear();
    const younger = await decide({
      current: "7.0.0",
      cache: { registryKey, checkedAt: now - DAY_MS + 1, latest: "7.0.0" },
    });
    expect(younger.refreshes).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("starts the first registry check when no cache exists", async () => {
  const before = Date.now();
  const decision = await decide({ current: "7.0.0" });
  expect(decision.update).toBeUndefined();
  expect(decision.refreshes).toBe(1);
  const written = JSON.parse(decision.cache!) as Record<string, unknown>;
  expect(Object.keys(written)).toEqual(["checkedAt", "registryKey"]);
  expect(written.checkedAt).toBeGreaterThanOrEqual(before);
});

it.each([
  ["unparseable JSON", "{ not json"],
  [
    "a cache with no registry identity",
    { checkedAt: fresh(), latest: "999.0.0" },
  ],
  ["a cache without checkedAt", { registryKey, latest: "999.0.0" }],
  [
    "a textual checkedAt",
    { registryKey, checkedAt: "yesterday", latest: "999.0.0" },
  ],
  ["a numeric latest", { registryKey, checkedAt: Date.now(), latest: 999 }],
])("replaces %s instead of announcing from it", async (_label, cache) => {
  const before = Date.now();
  const decision = await decide({ current: "7.0.0", cache });
  expect(decision.update).toBeUndefined();
  expect(decision.refreshes).toBe(1);
  const written = JSON.parse(decision.cache!) as Record<string, unknown>;
  expect(Object.keys(written)).toEqual(["checkedAt", "registryKey"]);
  expect(written.checkedAt).toBeGreaterThanOrEqual(before);
});
