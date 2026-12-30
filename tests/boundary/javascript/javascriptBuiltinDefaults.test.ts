import { analyzeJavaScriptFixtureResult } from "../../support/javascriptApplicationScope.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("retains CommonJS builtin effects and handle links", async () => {
  const root = await createTestTempDirectory("rea-builtin-commonjs-");
  await writeFile(
    join(root, "app.cjs"),
    `
    throw new Error("This source must only be parsed, never executed");
    const fs = require("node:fs");
    const {spawn: launch} = require("node:child_process");
    const timers = require("timers");
    const {get} = require("http");
    const proc = require("node:process");
    const text = fs.readFileSync("config.json", "utf8");
    const stream = fs.createReadStream("config.json"); stream.destroy();
    const child = launch("tool", []); child.kill("SIGTERM");
    const timer = timers.setTimeout(callback, 10); timers.clearTimeout(timer);
    get("http://example.test");
    const mode = proc.env.MODE;
    const absent = require("node:fs").default; absent.readFileSync("wrong-default");
    const external = require("./fs.js"); external.readFileSync("wrong-external");
    function shadowed(require) { const fs = require("node:fs"); fs.readFileSync("wrong"); }
  `,
  );
  const result = await analyzeJavaScriptFixtureResult(root);
  const nodes = result.semantic_graph.nodes;
  expect(
    nodes.filter(({ kind }) =>
      [
        "config-source",
        "resource",
        "child-process",
        "timer",
        "request",
      ].includes(kind),
    ),
  ).toHaveLength(6);
  expect(nodes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "config-source",
        properties: expect.objectContaining({ key: "config.json" }),
      }),
      expect.objectContaining({
        kind: "config-source",
        properties: expect.objectContaining({ key: "MODE" }),
      }),
      ...["createReadStream", "spawn", "setTimeout", "get"].map((method) =>
        expect.objectContaining({
          properties: expect.objectContaining({ method }),
        }),
      ),
    ]),
  );
  const relations = result.semantic_graph.relations;
  for (const relation of ["releases", "forwards-signal", "cancels-timer"])
    expect(relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ relation, resolution: "resolved" }),
      ]),
    );
});
