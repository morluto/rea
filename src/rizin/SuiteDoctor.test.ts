import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { createSuiteDoctor, type VersionOutcome } from "./SuiteDoctor.js";

const doctor = createSuiteDoctor({
  providerId: "rizin-suite-test",
  providerName: "rizin suite test",
  setting: "REA_RIZIN_COMMAND",
  defaultCommand: "rizin-suite-test",
  versionPattern: /rizin (\d+)\.(\d+)\.(\d+)/u,
  checkName: "rizin suite test installation",
});

const inspectWith = async (outcome: VersionOutcome): Promise<string> => {
  const directory = await createTestTempDirectory("rea-suite-doctor-");
  const command = join(directory, "rizin");
  await writeFile(command, "");
  await chmod(command, 0o700);
  const inspection = await doctor.inspect(
    { REA_RIZIN_COMMAND: command },
    { runVersion: async () => outcome, platform: "linux" },
  );
  const check = inspection.checks[0];
  if (check === undefined) throw new Error("expected a doctor check");
  return check.classification;
};

describe.skipIf(process.platform === "win32")(
  "SuiteDoctor version probe classification",
  () => {
    it("classifies a missing executable as missing_dependency", async () => {
      expect(await inspectWith({ ok: false, code: "ENOENT" })).toBe(
        "missing_dependency",
      );
    });

    it("classifies a refused launch as config_drift", async () => {
      expect(
        await inspectWith({ ok: false, code: "EACCES", spawnFailed: true }),
      ).toBe("config_drift");
    });

    it("classifies a failing probe as runtime_failure", async () => {
      expect(await inspectWith({ ok: false, code: "1" })).toBe(
        "runtime_failure",
      );
    });
  },
);
