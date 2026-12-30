import { join } from "node:path";
import { expect } from "vitest";
import { adbDisplayPartialObservationSchema } from "../../../src/domain/adb/adbDeviceAnalysis.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { writeShellStub } from "../../fixtures/shellStub.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest.skipIf(process.platform === "win32")(
  "returns the same partial display facts for a malformed physical size through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-adb-numeric-declarations-");
    const malformed = " \tPhysical size: 9007199254740993x2  \t";
    const binary = await writeShellStub(
      join(root, "adb"),
      `case "$*" in
start-server) ;;
version) printf 'Android Debug Bridge version 1.0.41\\nVersion 34.0.5-fixture\\nInstalled as %s\\n' "$0" ;;
"-s device shell wm size") printf '%s\\n' 'Physical size: 1080x2340' '${malformed}' 'Override size: 7x9' ;;
"-s device shell wm density") printf '%s\\n' 'Physical density: 320' 'Override density: 480' ;;
*) exit 91 ;;
esac
`,
    );
    const environment = {
      HOME: root,
      USERPROFILE: root,
      REA_ADB_PATH: binary,
      REA_LOG_LEVEL: "silent",
    };
    const output = await cli.run({
      arguments: ["inspect-adb-display", "device", "--json"],
      environment,
    });
    expect(output.exitCode, output.stderr).toBe(1);
    expect(output.json).toMatchObject({ code: "unreadable_output" });
    const { call } = await connectLocalToolsMcp(environment);
    const { error } = parseMcpToolError(
      await call("inspect_adb_display", { serial: "device" }),
    );
    expect(error).toEqual(output.json);
    expect(
      adbDisplayPartialObservationSchema.parse(
        error.details?.partial_observation,
      ),
    ).toMatchObject({
      provider_id: "adb",
      operation: "inspect_adb_display",
      reason: "physical_size_malformed",
      result: {
        serial: "device",
        physical_size: null,
        override_size: { width: 7, height: 9 },
        physical_density: 320,
        override_density: 480,
        numeric_issues: {
          sample: [
            {
              command: "wm size",
              field: "physical_size",
              reason: "unsafe_integer",
              raw_line: malformed,
            },
          ],
          total: 1,
        },
        coverage: "partial",
      },
    });
  },
);
