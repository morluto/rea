import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { VerifierFixture } from "./verifier-fixture.mjs";

export async function openScenarioProfileFixture() {
  const fixture = await VerifierFixture.open({
    prefix: "rea-bv-",
    private: false,
  });
  const { path } = fixture;
  fixture.releaseAfter(async () => {
    const entries = await readdir(path);
    assert.ok(
      !entries.some((entry) => entry.startsWith("rea-browser-scenario-")),
      "A scenario profile survived cleanup",
    );
  });
  return {
    fixture,
    temporary: { TMPDIR: path, TEMP: path, TMP: path },
  };
}
