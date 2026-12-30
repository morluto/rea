import { expect, it } from "vitest";
import { validateRegistrationEnvironment } from "../application/RegistrationEnvironmentValidation.js";
import { parseConfig } from "./parseConfig.js";

const IDA = { REA_IDA_MCP_CONFIG: "relative.json" };

const refusals = (environment: Readonly<Record<string, string>>) => {
  const config = parseConfig(environment);
  if (!config.ok) throw config.error;
  const { idaConfigurationFailure, ghidraConfigurationFailure, ...rest } =
    config.value;
  return {
    rest,
    ida: idaConfigurationFailure && [
      ...new Set(
        idaConfigurationFailure.settings.map(({ setting }) => setting),
      ),
    ],
    ghidra: ghidraConfigurationFailure?.settings.map(({ setting }) => setting),
  };
};

it.each(["relative.json", ""])(
  "retains the refused registration path %j and keeps other settings",
  (path) => {
    const environment = {
      REA_IDA_MCP_CONFIG: path,
      GHIDRA_INSTALL_DIR: "/opt/ghidra",
      REA_MCP_TOOL_FAMILIES: "pcap",
    };
    const { rest, ida, ghidra } = refusals(environment);
    expect(ida).toEqual(["REA_IDA_MCP_CONFIG"]);
    expect(ghidra).toBeUndefined();
    expect(rest).not.toHaveProperty("idaMcpConfigPath");
    expect(rest).toMatchObject({
      ghidraInstallDir: "/opt/ghidra",
      mcpToolFamilies: ["pcap"],
    });
    expect(
      validateRegistrationEnvironment(
        environment,
        new Set(),
        "effective",
        "linux",
      ).ok,
    ).toBe(false);
  },
);

it.each([
  ["a rejected value", { REA_GHIDRA_PROJECT_PATH: "/tmp/packed.gzf" }],
  [
    "a conflict found after the values are read",
    {
      REA_GHIDRA_PROJECT_PATH: "/tmp/saved.gpr",
      REA_GHIDRA_CHECKPOINT_DIR: "/tmp/checkpoints",
    },
  ],
])("keeps the IDA refusal separate from %s in Ghidra", (_name, settings) => {
  const { rest, ida, ghidra } = refusals({ ...IDA, ...settings });
  expect(ida).toEqual(["REA_IDA_MCP_CONFIG"]);
  expect(ghidra).toEqual(["REA_GHIDRA_PROJECT_PATH"]);
  expect(rest).not.toHaveProperty("idaMcpConfigPath");
  expect(rest).not.toHaveProperty("ghidraExistingProject");
});

it.each([
  ["REA_LOG_LEVEL", "loud"],
  ["HOPPER_LOADER_ARGS_JSON", "not-json"],
])("still refuses an invalid %s next to it", (setting, value) => {
  const config = parseConfig({ ...IDA, [setting]: value });
  if (config.ok) throw new Error("shared settings must stay valid");
  expect(config.error.settings).toContainEqual(
    expect.objectContaining({ setting }),
  );
});
