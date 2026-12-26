import { readdir, readFile, symlink } from "node:fs/promises";
import { expect } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import { functionDossierSchema } from "../../../src/domain/native/functionDossier.js";
import { createBinaryNinjaHeadlessFixture } from "../../fixtures/binaryNinjaHeadless.js";
import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";

workspaceCliTest(
  "binds complete function Evidence to a symlinked headless API and closes the view",
  async ({ cli, processes, workspace }) => {
    const fixture = await createBinaryNinjaHeadlessFixture(
      workspace,
      processes,
    );
    const alias = workspace.path("Selected installation");
    await symlink(
      fixture.environment.BINARY_NINJA_INSTALL_DIR,
      alias,
      "junction",
    );
    const result = await cli.run({
      arguments: [
        "function",
        fixture.target,
        "main",
        "--provider",
        "binary-ninja-headless",
        "--detail",
        "complete",
        "--json",
      ],
      freshProcess: true,
      environment: {
        ...fixture.environment,
        BINARY_NINJA_INSTALL_DIR: alias,
      },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = parseEvidence(result.json);
    expect(evidence).toMatchObject({
      subject: { identity: { format: "elf", sha256: fixture.sha256 } },
      provider: { id: "binary-ninja-headless" },
      operation: "analyze_function",
      confidence: "observed",
      authority: "shipped-artifact",
      evidence_links: [],
      limitations: expect.arrayContaining([
        expect.stringContaining("license"),
        expect.stringContaining("Pseudo C"),
      ]),
      raw_result: {
        engine: {
          view_type: "ELF",
          raw_sha256: fixture.sha256,
          raw_length: fixture.bytes.length,
          user_plugins_disabled: true,
          repository_plugins_disabled: true,
          user_settings_disabled: true,
        },
      },
    });
    const dossier = functionDossierSchema.parse(evidence.normalized_result);
    expect(dossier.procedure).toMatchObject({
      name: "main",
      address: "0x1000",
    });
    expect(dossier.pseudocode).toContain("return 0;");
    expect(dossier.assembly).toEqual(["0x1000: ret", "0x1004: nop"]);
    expect(dossier.callees).toMatchObject([{ address: "0x2000" }]);
    expect(dossier.outgoing_references).toContainEqual(
      expect.objectContaining({
        source_address: "0x1004",
        target_address: "0x2000",
      }),
    );
    expect(await fixture.events()).toBe("opened\nclosed\n");
    expect(await readdir(fixture.apiPackage)).toEqual(["__init__.py"]);
    expect((await readFile(fixture.target)).equals(fixture.bytes)).toBe(true);
  },
);
