import { describe, expect, it } from "vitest";
import { validateRegistrationEnvironment } from "../application/RegistrationEnvironmentValidation.js";
import { explicitSetupRegistrationEnvironment } from "../application/SetupRegistrationEnvironment.js";
import { ANALYSIS_SETTINGS } from "../domain/analysisSettingDefinitions.js";
import {
  inspectNativeAnalysisConfiguration,
  parseConfig,
} from "./parseConfig.js";

describe.each([
  {
    setting: "REA_GHIDRA_CANCEL_GRACE_MS",
    property: "ghidraCancelGrace",
    invalid: "99",
    selected: "750",
  },
  {
    setting: "REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS",
    property: "ghidraCheckpointSaveWait",
    invalid: "49",
    selected: "45000",
  },
] as const)("$setting", ({ setting, property, invalid, selected }) => {
  it("keeps REA starting on an invalid value and reports it to doctor and registration", () => {
    const environment = { [setting]: invalid };
    const config = parseConfig(environment);
    if (!config.ok) throw config.error;
    expect(config.value[property]?.ok).toBe(false);
    expect(inspectNativeAnalysisConfiguration(environment).issues).toEqual([
      expect.objectContaining({ setting: setting }),
    ]);
    expect(inspectNativeAnalysisConfiguration({}).issues).toEqual([]);
    const registration = validateRegistrationEnvironment(
      environment,
      new Set(),
      "effective",
      "linux",
    );
    if (registration.ok) throw new Error("registration accepted the value");
    expect(registration.error.settings).toEqual([
      expect.objectContaining({ setting: setting }),
    ]);
    expect(
      validateRegistrationEnvironment(
        {},
        new Set([setting]),
        "effective",
        "linux",
      ).ok,
    ).toBe(true);
  });

  it("is forwarded by setup when the caller selected it", () => {
    expect(
      explicitSetupRegistrationEnvironment({
        [setting]: selected,
        REA_UNRELATED: "1",
      }),
    ).toEqual({ [setting]: selected });
  });

  it("stays a launch-only control outside the runtime setting registry", () => {
    const seeds: (string | undefined)[] = Object.values(ANALYSIS_SETTINGS).map(
      (definition) =>
        "environment" in definition ? definition.environment : undefined,
    );
    expect(seeds).toContain("REA_GHIDRA_STARTUP_TIMEOUT_MS");
    expect(seeds).not.toContain(setting);
  });
});

const PROJECT = { REA_GHIDRA_PROJECT_PATH: "/tmp/packed.gzf" };

describe("Ghidra launch settings", () => {
  it.each([
    [
      "an unusable project with otherwise valid settings",
      {
        ...PROJECT,
        GHIDRA_INSTALL_DIR: "/opt/ghidra",
        JAVA_HOME: "/opt/jdk",
        REA_GHIDRA_PROGRAM_NAME: "selected",
      },
      ["REA_GHIDRA_PROJECT_PATH"],
    ],
    [
      "individually valid settings that conflict",
      {
        REA_GHIDRA_PROJECT_PATH: "/tmp/saved.gpr",
        REA_GHIDRA_CHECKPOINT_DIR: "/tmp/checkpoints",
      },
      ["REA_GHIDRA_PROJECT_PATH"],
    ],
    ["a relative Java home", { JAVA_HOME: "jdk" }, ["JAVA_HOME"]],
  ])(
    "keeps %s out of the configuration as one refused unit",
    (_name, settings, refused) => {
      const config = parseConfig({
        ...settings,
        REA_MCP_TOOL_FAMILIES: "pcap",
      });
      if (!config.ok) throw config.error;
      const { ghidraConfigurationFailure, ...rest } = config.value;
      expect(
        ghidraConfigurationFailure?.settings.map(({ setting }) => setting),
      ).toEqual(refused);
      expect(rest.mcpToolFamilies).toEqual(["pcap"]);
      expect(rest.ghidraInstallDir).toBeUndefined();
      expect(rest.ghidraJavaHome).toBeUndefined();
      expect(rest).not.toHaveProperty("ghidraExistingProject");
      expect(rest).not.toHaveProperty("ghidraCheckpointDirectory");
      expect(
        inspectNativeAnalysisConfiguration(settings).issues.map(
          ({ setting }) => setting,
        ),
      ).toEqual(refused);
      expect(
        validateRegistrationEnvironment(
          settings,
          new Set(),
          "effective",
          "linux",
        ).ok,
      ).toBe(false);
    },
  );

  it.each([
    ["REA_LOG_LEVEL", "loud"],
    ["REA_MCP_TOOL_FAMILIES", "no-such-family"],
    ["REA_IDA_MCP_CONFIG", "relative.json"],
    ["HOPPER_LOADER_ARGS_JSON", "not-json"],
  ])("still refuses an invalid %s next to them", (setting, value) => {
    const config = parseConfig({ ...PROJECT, [setting]: value });
    if (config.ok) throw new Error("shared settings must stay valid");
    expect(config.error.settings).toContainEqual(
      expect.objectContaining({ setting }),
    );
  });
});
