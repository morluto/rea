import { xmlKeyedArchiveLeaf as archive } from "../fixtures/keyedArchiveXmlLeaf.js";
import { mkdir, writeFile } from "node:fs/promises";

import { build } from "plist";
import { expect } from "vitest";
import { z } from "zod";

import { workspaceCliTest } from "../support/cli/workspaceCliFixture.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { keyedArchiveResultSchema } from "../../src/domain/apple/keyedArchive.js";

workspaceCliTest(
  "advertises the keyed archive page size in the compiled CLI",
  async ({ cli }) => {
    const output = await cli.run({
      arguments: ["inspect-keyed-archive", "--schema", "--json"],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    expect(output.json).toMatchObject({
      options: { properties: { limit: { default: 256 } } },
    });
  },
);

for (const targetKind of ["standalone", "bundle"] as const) {
  workspaceCliTest(
    `selects ${targetKind} keyed archives consistently through CLI and MCP`,
    async ({ cli, workspace }) => {
      const target = workspace.path(
        targetKind === "standalone" ? "sample.plist" : "Static.app",
      );
      const selector =
        targetKind === "standalone" ? "." : "Resources/Model.plist";
      if (targetKind === "standalone") await writeFile(target, archive);
      else {
        await mkdir(workspace.path("Static.app/Resources"), {
          recursive: true,
        });
        await writeFile(
          workspace.path("Static.app/Info.plist"),
          build({ CFBundleIdentifier: "org.example.staticarchive" }),
        );
        await writeFile(
          workspace.path("Static.app/Resources/Model.plist"),
          archive,
        );
      }
      const omitted = await cli.run({
        arguments: ["inspect-keyed-archive", target, "--json"],
      });
      const explicit = await cli.run({
        arguments: ["inspect-keyed-archive", target, selector, "--json"],
      });
      expect(explicit.exitCode).toBe(0);
      const result = z.object({ normalized_result: keyedArchiveResultSchema });
      const expected = result.parse(explicit.json).normalized_result;
      expect(expected).toMatchObject({ total_objects: 2 });
      if (targetKind === "standalone") {
        expect(omitted.exitCode).toBe(0);
        expect(result.parse(omitted.json).normalized_result).toEqual(expected);
      } else {
        expect(omitted.exitCode).toBe(1);
        expect(omitted.json).toMatchObject({
          code: "invalid_request",
          recovery: {
            kind: "inspect_input_contract",
            operation: "inspect_keyed_archive",
          },
          details: {
            issues: [{ path: ["archive"], reason: "missing_argument" }],
          },
        });
      }
      const call = await cli.sharedMcpCall!();
      try {
        const opened = await call(
          targetKind === "standalone" ? "open_binary" : "open_bundle_resources",
          { path: target },
        );
        expect(opened.isError).not.toBe(true);
        const withoutSelector = await call("inspect_keyed_archive", {});
        if (targetKind === "standalone") {
          expect(withoutSelector.isError).not.toBe(true);
          expect(
            result.parse(withoutSelector.structuredContent).normalized_result,
          ).toEqual(expected);
        } else {
          expect(parseMcpToolError(withoutSelector).error).toMatchObject({
            code: "invalid_request",
            recovery: {
              kind: "inspect_input_contract",
              operation: "inspect_keyed_archive",
            },
            details: {
              issues: [{ path: ["path"], reason: "missing_argument" }],
            },
          });
        }
        const selected = await call("inspect_keyed_archive", {
          path: selector,
        });
        expect(selected.isError).not.toBe(true);
        expect(
          result.parse(selected.structuredContent).normalized_result,
        ).toEqual(expected);
      } finally {
        await call("close_binary", {});
      }
    },
  );
}

workspaceCliTest(
  "names the archive argument when a bundle member is absent or noncanonical",
  async ({ cli, workspace }) => {
    const bundle = workspace.path("Static.app");
    await mkdir(bundle);
    await writeFile(
      workspace.path("Static.app/Info.plist"),
      build({ CFBundleIdentifier: "org.example.staticarchive" }),
    );
    await writeFile(workspace.path("Static.app/sample.plist"), archive);
    for (const [selection, reason] of [
      ["absent.plist", "invalid_value"],
      ["../sample.plist", "invalid_format"],
    ] as const) {
      const result = await cli.run({
        arguments: ["inspect-keyed-archive", bundle, selection, "--json"],
      });
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        recovery: {
          kind: "inspect_input_contract",
          operation: "inspect_keyed_archive",
        },
        details: {
          operation: "inspect_keyed_archive",
          issues: [{ path: ["archive"], reason }],
        },
      });
    }
  },
);

workspaceCliTest(
  "retains the canonical selector field and recovery through public MCP",
  async ({ cli, workspace }) => {
    const path = workspace.path("sample.plist");
    await writeFile(path, archive);
    const call = await cli.sharedMcpCall!();
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
    const rejected = await call("inspect_keyed_archive", {
      path: "absent.plist",
    });
    expect(rejected.isError).toBe(true);
    expect(parseMcpToolError(rejected).error).toMatchObject({
      code: "invalid_request",
      recovery: {
        kind: "inspect_input_contract",
        operation: "inspect_keyed_archive",
      },
      details: { issues: [{ path: ["path"], reason: "invalid_value" }] },
    });
    const valid = await call("inspect_keyed_archive", {});
    expect(valid.isError, JSON.stringify(valid.content)).not.toBe(true);
    expect(valid.structuredContent).toMatchObject({
      normalized_result: { total_objects: 2 },
    });
  },
);
