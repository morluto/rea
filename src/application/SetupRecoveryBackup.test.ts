import { createHash } from "node:crypto";
import { link, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { preserveCurrentRecoveryBackup } from "./SetupRecoveryBackup.js";

describe("recovery backup preservation", () => {
  it.skipIf(process.platform === "win32")(
    "selects an independent recovery snapshot when the first backup is a hard link",
    async () => {
      const directory = await createTestTempDirectory("rea-recovery-link-");
      const source = join(directory, "SKILL.md");
      const original = "# skill\n";
      await writeFile(source, original);
      await link(source, `${source}.rea.backup`);

      const preserved = await preserveCurrentRecoveryBackup(
        `${source}.rea.backup`,
        source,
        original,
      );

      expect(preserved.ok && preserved.value).toMatch(/\.recovery$/);
      if (!preserved.ok) throw new Error(preserved.error.detail);
      await writeFile(source, "# edited\n");
      expect(await readFile(preserved.value, "utf8")).toBe(original);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses when every recovery path is a hard link",
    async () => {
      const directory = await createTestTempDirectory("rea-recovery-links-");
      const source = join(directory, "SKILL.md");
      const original = "# skill\n";
      await writeFile(source, original);
      await link(source, `${source}.rea.backup`);
      const hash = createHash("sha256").update(original).digest("hex");
      await link(source, `${source}.rea.backup.${hash}.recovery`);

      const preserved = await preserveCurrentRecoveryBackup(
        `${source}.rea.backup`,
        source,
        original,
      );

      expect(preserved).toMatchObject({
        ok: false,
        error: { kind: "occupied" },
      });
      if (preserved.ok) throw new Error("Expected a refusal");
      expect(preserved.error.detail).toContain("multiple hard links");
      expect(await readFile(source, "utf8")).toBe(original);
    },
  );
});
