import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { VerifierFixture } from "./verifier-fixture.mjs";

export async function openScenarioProfileFixture() {
  const root = await VerifierFixture.open({
    prefix: "rea-bv-",
    private: false,
  });
  const { path } = root;
  const checkProfiles = async () => {
    const entries = await readdir(path);
    assert.ok(
      !entries.some((entry) => entry.startsWith("rea-browser-scenario-")),
      "A scenario profile survived cleanup",
    );
  };
  const fixture = new VerifierFixture({
    path,
    close: async () => {
      await checkProfiles();
      await root.release();
    },
  });
  fixture.releaseAfter(checkProfiles);
  return {
    fixture,
    temporary: { TMPDIR: path, TEMP: path, TMP: path },
  };
}
