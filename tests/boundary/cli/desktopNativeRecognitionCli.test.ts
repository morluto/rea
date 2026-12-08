import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import {
  buildManagedPeFixture,
  buildNativePeFixture,
} from "../../../src/dotnet/ManagedPe.fixture.js";
import { desktopApplicationSchema } from "../../../src/domain/desktopApplication.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "recognises a native SDL release the same way over CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-desktop-native-cli-");
    for (const [path, bytes] of [
      ["PPSSPPWindows64.exe", buildNativePeFixture({ references: [] })],
      ["SDL2.dll", buildNativePeFixture({ references: [] })],
      ["assets/ui_atlas.zim", "atlas"],
    ] as const) {
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), bytes);
    }
    const result = await cli.run({
      arguments: ["inspect-desktop-application", root, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = desktopApplicationSchema.parse(
      parseEvidence(result.json).normalized_result,
    );
    const pathOf = new Map(
      report.files.map((file) => [file.file_id, file.path]),
    );
    expect(report.candidates.map(({ family }) => family)).toEqual(["native"]);
    expect(report.components.map(({ name }) => name)).toEqual(["SDL"]);
    expect(
      report.next_probes.map(({ operation, file_id }) => [
        operation,
        pathOf.get(file_id),
      ]),
    ).toEqual([
      ["inspect_pe_imports", "PPSSPPWindows64.exe"],
      ["inspect_pe_resources", "PPSSPPWindows64.exe"],
    ]);

    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_desktop_application", {
      path: root,
      detail: "complete",
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const mcp = desktopApplicationSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect({
      candidates: mcp.candidates,
      components: mcp.components,
      next_probes: mcp.next_probes,
      deferred_probes: mcp.deferred_probes,
    }).toEqual({
      candidates: report.candidates,
      components: report.components,
      next_probes: report.next_probes,
      deferred_probes: report.deferred_probes,
    });
  },
);

cliTest(
  "keeps deferred runtime-facade counts in the default MCP summary",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-desktop-deferred-mcp-");
    const assembly = buildManagedPeFixture({ references: ["System.Runtime"] });
    for (const name of ["Game.dll", "System.Xml.dll", "System.Linq.dll"])
      await writeFile(join(root, name), assembly);
    await writeFile(join(root, "Game.runtimeconfig.json"), "{}");
    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_desktop_application", { path: root });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const summary = parseEvidence(response.structuredContent)
      .normalized_result as {
      summary: { deferred_probes: unknown; next_probe_groups: unknown };
    };
    expect(summary.summary.deferred_probes).toEqual([
      expect.objectContaining({
        operation: "inspect_managed_artifact",
        reason: "runtime-facade",
        count: 2,
      }),
    ]);
    // The fixture embeds a manifest resource, which Game.dll also offers.
    expect(summary.summary.next_probe_groups).toEqual([
      expect.objectContaining({
        operation: "inspect_managed_artifact",
        count: 1,
        example: expect.objectContaining({ priority: "application" }),
      }),
      expect.objectContaining({
        operation: "inspect_artifact",
        count: 1,
        example: expect.objectContaining({ priority: "application" }),
      }),
    ]);
  },
);
