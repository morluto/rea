import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import {
  providerCommandFailureReason,
  resolveProviderCommand,
  selectProviderCommand,
} from "../../src/composition/selectProviderCommand.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

const posixOnly = test.skipIf(process.platform === "win32");

const identity = {
  providerId: "example",
  operation: "inspect_example",
  setting: "REA_EXAMPLE_COMMAND",
  defaultCommand: "example",
  remediation: "Install example.",
};

describe("shared provider command lookup", () => {
  posixOnly("resolves a bare name on PATH to its executable file", async () => {
    const root = await createTestTempDirectory("provider-command-");
    const executable = join(root, "example");
    await writeFile(executable, "#!/bin/sh\n");
    await chmod(executable, 0o755);
    expect(
      resolveProviderCommand("example", { PATH: root }, process.platform),
    ).toEqual({ ok: true, value: executable });
  });

  posixOnly(
    "distinguishes a missing bare name from a non-executable path",
    async () => {
      const root = await createTestTempDirectory("provider-command-");
      const plain = join(root, "plain");
      await writeFile(plain, "data");
      expect(
        resolveProviderCommand("example", { PATH: root }, process.platform),
      ).toEqual({ ok: false, error: { kind: "not_found" } });
      expect(
        resolveProviderCommand(plain, { PATH: root }, process.platform),
      ).toEqual({ ok: false, error: { kind: "not_executable", path: plain } });
    },
  );

  test("reports an invalid PATHEXT entry on Windows", () => {
    expect(
      resolveProviderCommand(
        "example",
        { PATH: "C:\\tools", PATHEXT: ".EXE;EXE" },
        "win32",
      ),
    ).toEqual({
      ok: false,
      error: { kind: "invalid_extension", extension: "EXE" },
    });
  });

  test("names the provider command in each refusal", () => {
    expect(
      providerCommandFailureReason("floss", "floss", { kind: "not_found" }),
    ).toBe("The floss command floss was not found on PATH.");
    expect(
      providerCommandFailureReason("yara", "./yara", {
        kind: "not_executable",
        path: "/work/yara",
      }),
    ).toBe(
      "The yara command /work/yara was not found or is not an executable file.",
    );
    expect(
      providerCommandFailureReason("yara", "yara", {
        kind: "invalid_extension",
        extension: "EXE",
      }),
    ).toBe("PATHEXT contains an invalid extension (EXE).");
  });

  test("selection refuses through the shared lookup with provider remediation", () => {
    const selected = selectProviderCommand(
      identity,
      { PATH: "C:\\tools", PATHEXT: ".EXE;EXE" },
      "win32",
    )();
    expect(selected.ok).toBe(false);
    if (selected.ok) return;
    expect(selected.error.message).toContain(
      "PATHEXT contains an invalid extension (EXE).",
    );
    expect(selected.error.remediationAction).toBe("Install example.");
  });
});
