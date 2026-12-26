import { describe, expect, it } from "vitest";
import { validateRegistrationEnvironment } from "../application/RegistrationEnvironmentValidation.js";
import { explicitSetupRegistrationEnvironment } from "../application/SetupRegistrationEnvironment.js";
import { ANALYSIS_SETTINGS } from "../domain/analysisSettingDefinitions.js";
import {
  inspectNativeAnalysisConfiguration,
  parseConfig,
} from "./parseConfig.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import {
  ghidraCancelGraceFacts,
  parseGhidraCancelGrace,
} from "./ghidraCancelGrace.js";
import {
  ghidraCheckpointSaveWaitLimit,
  ghidraCheckpointSaveWaitRecovery,
  parseGhidraCheckpointSaveWait,
} from "./ghidraCheckpointSaveWait.js";

const CANCEL_GRACE = "REA_GHIDRA_CANCEL_GRACE_MS";
const CHECKPOINT_SAVE_WAIT = "REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS";

const durations = [
  {
    setting: CANCEL_GRACE,
    property: "ghidraCancelGrace",
    field: "graceMs",
    parse: parseGhidraCancelGrace,
    defaultMs: 2_000,
    minimum: 100,
    maximum: 60_000,
    sample: 750,
    formattedValues: ["1e3", "2_000", "2s"],
  },
  {
    setting: CHECKPOINT_SAVE_WAIT,
    property: "ghidraCheckpointSaveWait",
    field: "waitMs",
    parse: parseGhidraCheckpointSaveWait,
    defaultMs: 30_000,
    minimum: 50,
    maximum: 600_000,
    sample: 45_000,
    formattedValues: ["1e4", "30_000", "30s"],
  },
] as const;

describe.each(durations)(
  "$setting",
  ({
    setting,
    property,
    field,
    parse,
    defaultMs,
    minimum,
    maximum,
    sample,
    formattedValues,
  }) => {
    it.each([undefined, minimum, sample, maximum])(
      "resolves the launch duration for %j",
      (ms) => {
        const config = parseConfig(
          ms === undefined ? {} : { [setting]: String(ms) },
        );
        if (!config.ok) throw config.error;
        expect(config.value[property]).toEqual({
          ok: true,
          value: {
            [field]: ms ?? defaultMs,
            source: ms === undefined ? "default" : "setting",
          },
        });
      },
    );

    it.each([
      String(minimum - 1),
      String(maximum + 1),
      "99999999999999999999",
      "0",
      "",
      "-1",
      "0500",
      ...formattedValues,
      "1500.5",
      " 1500",
    ])("refuses %j without using the default", (raw) => {
      const parsed = parse(raw);
      if (parsed.ok) throw new Error(`accepted ${JSON.stringify(raw)}`);
      expect(parsed.error).toBeInstanceOf(ConfigurationError);
      expect(parsed.error.settings).toHaveLength(1);
      expect(parsed.error.settings[0]?.setting).toBe(setting);
      expect(parsed.error.settings[0]?.constraint).toContain(
        `from ${minimum} to ${maximum}`,
      );
      expect(parsed.error.remediationAction).toContain(
        "environment that starts REA",
      );
      if (raw.trim().length > 2)
        expect(parsed.error.settings[0]?.constraint).not.toContain(raw);
    });

    it("reports a refused duration to doctor and registration while allowing startup", () => {
      const invalid = String(minimum - 1);
      const environment = { [setting]: invalid };
      const config = parseConfig(environment);
      if (!config.ok) throw config.error;
      expect(config.value[property]?.ok).toBe(false);
      expect(inspectNativeAnalysisConfiguration(environment).issues).toEqual([
        expect.objectContaining({ setting }),
      ]);
      const validate = (value: string, unresolved = new Set<string>()) =>
        validateRegistrationEnvironment(
          { [setting]: value },
          unresolved,
          "effective",
          "linux",
        );
      const registration = validate(invalid);
      if (registration.ok) throw new Error("registration accepted the value");
      expect(registration.error.settings).toEqual([
        expect.objectContaining({ setting }),
      ]);
      expect(validate("$DURATION_MS", new Set([setting])).ok).toBe(true);
    });

    it("is forwarded by setup when the caller selected it", () => {
      const selected = String(sample);
      expect(
        explicitSetupRegistrationEnvironment({
          [setting]: selected,
          REA_UNRELATED: "1",
        }),
      ).toEqual({ [setting]: selected });
    });
  },
);

it("reports no doctor issues for an empty environment", () => {
  expect(inspectNativeAnalysisConfiguration({}).issues).toEqual([]);
});

it("keeps launch-only durations out of the runtime setting registry", () => {
  const seeds = Object.values(ANALYSIS_SETTINGS).map((definition) =>
    "environment" in definition ? definition.environment : undefined,
  );
  expect(seeds).toContain("REA_GHIDRA_STARTUP_TIMEOUT_MS");
  for (const { setting } of durations) expect(seeds).not.toContain(setting);
});

it("states the control, effective value, source and range", () => {
  expect(ghidraCancelGraceFacts({ graceMs: 750, source: "setting" })).toBe(
    `${CANCEL_GRACE} is 750 ms (source launch environment; default 2000, floor 100, maximum 60000)`,
  );
  expect(ghidraCancelGraceFacts({ graceMs: 2_000, source: "default" })).toBe(
    `${CANCEL_GRACE} is 2000 ms (source default; default 2000, floor 100, maximum 60000)`,
  );
});

it("reports the control, effective value, source and range of an exhausted wait", () => {
  expect(
    ghidraCheckpointSaveWaitLimit({ waitMs: 1_200, source: "setting" }),
  ).toEqual({
    control_kind: "environment",
    environment: CHECKPOINT_SAVE_WAIT,
    effective_value: 1_200,
    unit: "ms",
    minimum: 50,
    maximum: 600_000,
    default_value: 30_000,
    applies_at: "next_startup",
  });
  const raised = ghidraCheckpointSaveWaitRecovery({
    waitMs: 1_200,
    source: "setting",
  });
  expect(raised).toContain(
    `${CHECKPOINT_SAVE_WAIT} is 1200 ms (source launch environment`,
  );
  expect(raised).toContain("floor 50, maximum 600000");
  expect(raised).toContain("restart REA");
  expect(raised).toContain("update_analysis_settings does not change it");
  expect(raised).toContain(
    "cannot make an MCP client wait longer: that client's own request deadline is separate and unknown to REA",
  );
  const unset = ghidraCheckpointSaveWaitRecovery({
    waitMs: 30_000,
    source: "default",
  });
  expect(unset).toContain(
    `${CHECKPOINT_SAVE_WAIT} is 30000 ms (source default`,
  );
  expect(
    ghidraCheckpointSaveWaitRecovery({ waitMs: 600_000, source: "setting" }),
  ).toContain("already at its maximum");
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
    ["HOPPER_LOADER_ARGS_JSON", "not-json"],
  ])("still refuses an invalid %s next to them", (setting, value) => {
    const config = parseConfig({ ...PROJECT, [setting]: value });
    if (config.ok) throw new Error("shared settings must stay valid");
    expect(config.error.settings).toContainEqual(
      expect.objectContaining({ setting }),
    );
  });
});
