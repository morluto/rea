import { readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import {
  createEvidenceBundle,
  parseEvidenceBundle,
  serializeEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest.for([
  { code: "EPERM", overwrite: false },
  { code: "EXDEV", overwrite: false },
  { code: "EPERM", overwrite: true },
] as const)(
  "evidence-export reports $code and honors explicit overwrite=$overwrite",
  async ({ code, overwrite }, { cli }) => {
    const root = await createTestTempDirectory("rea-link-cli-");
    const source = join(root, "source.json");
    const output = join(root, "out.json");
    const marker = join(root, "marker.json");
    await writeFile(source, serializeEvidenceBundle(createEvidenceBundle([])));
    if (overwrite) await writeFile(output, "previous output");
    const reply = await cli.run({
      cwd: root,
      arguments: [
        "evidence-export",
        source,
        output,
        ...(overwrite ? ["--overwrite"] : []),
        "--json",
      ],
      environment: {
        HOME: root,
        REA_LOG_LEVEL: "silent",
        REA_TEST_EVIDENCE_PUBLICATION: JSON.stringify({
          prefix: join(await realpath(root), ".rea-write-"),
          marker,
          hardlink_failure: code,
        }),
        NODE_OPTIONS: `--import=${pathToFileURL(resolve("tests/fixtures/evidencePublicationPreload.mjs")).href}`,
      },
    });
    expect(reply.exitCode).toBe(overwrite ? 0 : 1);
    if (overwrite) {
      expect(
        parseEvidenceBundle(JSON.parse(await readFile(output, "utf8"))).records,
      ).toEqual([]);
      expect((await readdir(root)).sort()).toEqual(["out.json", "source.json"]);
      return;
    }
    expect(reply.json).toMatchObject({
      code: "resource_constraint",
      retry_class: "change_first",
      retryable: false,
      details: {
        reason: "hardlink-publication-refused",
        system_code: code,
        path: output,
      },
    });
    if (code === "EPERM")
      expect(reply.json).toMatchObject({
        details: { related_cli_flags: { overwrite: "--overwrite" } },
      });
    else expect(JSON.stringify(reply.json)).not.toContain("--overwrite");
    expect(JSON.parse(await readFile(marker, "utf8"))).toEqual({
      hardlink_failure: code,
    });
    expect((await readdir(root)).sort()).toEqual([
      "marker.json",
      "source.json",
    ]);
  },
);
