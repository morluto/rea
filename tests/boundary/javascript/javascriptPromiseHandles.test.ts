import { analyzeJavaScriptFixtureResult } from "../../support/javascriptApplicationScope.js";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.each(["promise", "awaited", "reassigned", "opaque"] as const)(
  "distinguishes the FileHandle carrier %s in application analysis",
  async (mode) => {
    const root = await createTestTempDirectory("rea-promise-handle-");
    const bodies = {
      promise: 'const handle = open("input.txt", "r");',
      awaited: 'const handle = await open("input.txt", "r");',
      reassigned: 'let handle = open("input.txt", "r"); handle = await handle;',
      opaque:
        'let handle = open("input.txt", "r"); const ready = await handle; eval("handle = ready");',
    };
    const source = `import {open} from "node:fs/promises";\n${bodies[mode]}\nhandle.close();\n`;
    const sha = createHash("sha256").update(source).digest("hex");
    await Promise.all([
      writeFile(
        join(root, "package.json"),
        JSON.stringify({
          name: "promise-handle",
          type: "module",
          main: "main.js",
        }),
      ),
      writeFile(join(root, "main.js"), source),
    ]);
    const result = await analyzeJavaScriptFixtureResult(root);
    expect(result.statistics.parsed_javascript_files).toBe(1);
    expect(result.statistics.parse_failures).toBe(0);
    const graph = result.semantic_graph;
    expect(graph.nodes.filter(({ kind }) => kind === "resource")).toHaveLength(
      1,
    );
    expect(
      graph.relations.filter(({ relation }) => relation === "acquires"),
    ).toHaveLength(1);
    expect(
      graph.relations.filter(({ relation }) => relation === "releases"),
    ).toHaveLength(mode === "promise" ? 0 : 1);
    if (mode === "reassigned" || mode === "opaque") {
      const resource = graph.nodes.find(({ kind }) => kind === "resource");
      expect(
        graph.relations.filter(({ relation }) => relation === "releases"),
      ).toEqual([
        expect.objectContaining({
          resolution: "candidate",
          target_node_id: resource?.node_id,
        }),
      ]);
      expect(graph.unknowns).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            family: "resource-lifecycle",
            reason: "ambiguous-target",
            relation_kinds: ["releases"],
            candidate_node_ids: [resource?.node_id],
          }),
        ]),
      );
    }
    expect(
      graph.nodes.some(
        ({ identity }) =>
          identity.artifact_sha256 === sha &&
          identity.module_path === "main.js",
      ),
    ).toBe(true);
  },
);
