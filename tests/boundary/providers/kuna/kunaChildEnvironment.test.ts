import { afterEach, expect, it } from "vitest";

import { kunaChildEnvironment } from "../../../../src/kuna/KunaInstallation.js";
import type { KunaConfiguration } from "../../../../src/kuna/KunaConfiguration.js";

const configuration = {
  command: "/bin/kuna",
  cacheRoot: "/cache/kuna",
  jobs: 1,
} as unknown as KunaConfiguration;

const saved = { specs: process.env.KUNA_SPECS, home: process.env.SLEIGHHOME };
afterEach(() => {
  for (const [key, value] of [
    ["KUNA_SPECS", saved.specs],
    ["SLEIGHHOME", saved.home],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it("forwards the engine's own spec variables to the child", () => {
  process.env.KUNA_SPECS = "/specs";
  process.env.SLEIGHHOME = "/sleigh";
  const env = kunaChildEnvironment(configuration);
  expect(env.KUNA_SPECS).toBe("/specs");
  expect(env.SLEIGHHOME).toBe("/sleigh");
  // The cache home still wins over the caller's HOME.
  expect(env.HOME).toBe("/cache/kuna/home");
  expect(env.NO_COLOR).toBe("1");
});

it("leaves the variables absent when the caller set neither", () => {
  delete process.env.KUNA_SPECS;
  delete process.env.SLEIGHHOME;
  const env = kunaChildEnvironment(configuration);
  expect(env.KUNA_SPECS).toBeUndefined();
  expect(env.SLEIGHHOME).toBeUndefined();
});
