import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, expect, it as test } from "vitest";

import { explicitSetupRegistrationEnvironment } from "../../../../src/application/SetupRegistrationEnvironment.js";
import { absoluteCallerPath } from "../../../../src/filesystem/callerPath.js";
import { readKunaConfiguration } from "../../../../src/kuna/KunaConfiguration.js";
import { kunaChildEnvironment } from "../../../../src/kuna/KunaInstallation.js";
import type { KunaProcessLauncher } from "../../../../src/kuna/KunaCommand.js";
import { spawnOwnedProviderProcess } from "../../../../src/process/ProviderProcess.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { session } from "./kunaSessionFixture.js";

const it = test.skipIf(process.platform === "win32");

const saved = {
  specs: process.env.KUNA_SPECS,
  home: process.env.SLEIGHHOME,
};

afterEach(() => {
  for (const [key, value] of [
    ["KUNA_SPECS", saved.specs],
    ["SLEIGHHOME", saved.home],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it("forwards specification paths from the selected environment", () => {
  process.env.KUNA_SPECS = "/ambient/specs";
  process.env.SLEIGHHOME = "/ambient/sleigh";
  const configured = readKunaConfiguration(
    {
      REA_KUNA_COMMAND: "/opt/kuna/kuna",
      HOME: "/home/analyst",
      KUNA_SPECS: "/caller/specs",
      SLEIGHHOME: "/caller/sleigh",
    },
    "linux",
  );
  if (!configured.ok) throw new Error(configured.error.reason);
  expect(configured.value.externalSpecs).toEqual([
    { variable: "KUNA_SPECS", path: "/caller/specs" },
    { variable: "SLEIGHHOME", path: "/caller/sleigh" },
  ]);
  const env = kunaChildEnvironment(configured.value);
  expect(env).toMatchObject({
    KUNA_SPECS: "/caller/specs",
    SLEIGHHOME: "/caller/sleigh",
    HOME: "/home/analyst/.cache/rea/kuna/home",
    NO_COLOR: "1",
  });
});

it("resolves a relative specification path from the working directory", () => {
  const configured = readKunaConfiguration(
    {
      REA_KUNA_COMMAND: "/opt/kuna/kuna",
      HOME: "/home/analyst",
      KUNA_SPECS: "relative/specs",
    },
    "linux",
  );
  if (!configured.ok) throw new Error(configured.error.reason);
  const path = absoluteCallerPath("relative/specs");
  expect(configured.value.externalSpecs).toEqual([
    { variable: "KUNA_SPECS", path },
  ]);
  expect(kunaChildEnvironment(configured.value).KUNA_SPECS).toBe(path);
});

it("omits specification variables the selected environment did not set", () => {
  process.env.KUNA_SPECS = "/ambient/specs";
  process.env.SLEIGHHOME = "/ambient/sleigh";
  const configured = readKunaConfiguration(
    {
      REA_KUNA_COMMAND: "/opt/kuna/kuna",
      HOME: "/home/analyst",
      KUNA_SPECS: "",
    },
    "linux",
  );
  if (!configured.ok) throw new Error(configured.error.reason);
  expect(configured.value.externalSpecs).toEqual([]);
  const env = kunaChildEnvironment(configured.value);
  expect(env.KUNA_SPECS).toBeUndefined();
  expect(env.SLEIGHHOME).toBeUndefined();
});

it("gives the version probe the provider environment, not the ambient one", async () => {
  process.env.KUNA_SPECS = "/ambient/specs";
  process.env.SLEIGHHOME = "/ambient/sleigh";
  const root = await createTestTempDirectory("rea-kuna-spec-env-");
  const specs = join(root, "specs");
  const sleigh = join(root, "sleigh");
  await mkdir(specs);
  await mkdir(sleigh);
  await writeFile(join(specs, "x.sla"), "spec");
  let child: NodeJS.ProcessEnv | undefined;
  const launcher: KunaProcessLauncher = async (options) => {
    child ??= options.hostEnvironment;
    return spawnOwnedProviderProcess(options);
  };
  await session(
    "rea-kuna-spec-env-session-",
    {},
    { KUNA_SPECS: specs, SLEIGHHOME: sleigh },
    launcher,
  );
  expect(child).toMatchObject({
    KUNA_SPECS: specs,
    SLEIGHHOME: sleigh,
    NO_COLOR: "1",
  });
});

it("records explicitly selected specification paths in setup registrations", () => {
  expect(
    explicitSetupRegistrationEnvironment({
      KUNA_SPECS: "/opt/kuna/specs",
      SLEIGHHOME: "/opt/sleigh",
      UNRELATED: "dropped",
    }),
  ).toEqual({ KUNA_SPECS: "/opt/kuna/specs", SLEIGHHOME: "/opt/sleigh" });
  // An explicitly empty selection is saved as written, not as the working directory.
  expect(
    explicitSetupRegistrationEnvironment({ KUNA_SPECS: "", SLEIGHHOME: "" }),
  ).toEqual({ KUNA_SPECS: "", SLEIGHHOME: "" });
});
