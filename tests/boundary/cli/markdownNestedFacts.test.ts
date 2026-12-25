import { CliOutcome } from "../../../src/cliLogging.js";
import { registerCliCommand } from "../../../src/cli/commandRegistry.js";
import { captureResultOutput } from "../../support/cli/capturedOutput.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { renderedText } from "../../support/cli/renderedText.js";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createMarkdownRenderer } from "vitepress";
import { parseFragment } from "parse5";

import { renderCliDocument } from "../../../src/cli/cliOutput.js";
import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";

it("keeps source keys literal in Markdown headings through CLI result output", async () => {
  const value = Object.freeze({
    "<schema>&amp;": 0,
    "[link](target)": Object.freeze([Object.freeze({ retained: true })]),
    "*bundle*": Object.freeze({ leaf: "seen" }),
    _under_: Object.freeze({ leaf: "literal underscores" }),
    plain_field: 0,
    "parent\\": Object.freeze({
      "`code`\r\n\r## fake": Object.freeze({ leaf: "retained" }),
    }),
    plain: Object.freeze({ nested: Object.freeze({ value: false }) }),
  });
  const original = JSON.stringify(value);
  const args = ["facts", "--format", "md"];
  const { output, text } = captureResultOutput(args);
  if (output === undefined) throw new Error("Missing CLI result output owner");
  const cli = createCommandCli(output);
  registerCliCommand(cli, "facts", { run: () => new CliOutcome(value) });
  let fallback = "";
  await cli.serve(args, {
    exit: (code) => expect(code).toBe(0),
    stdout: (text) => {
      if (!output.handled) fallback += text;
    },
  });
  expect(fallback).toBe("");
  expect(output.handled).toBe(true);
  expect(output.failed).toBe(false);
  const markdown = text();
  expect(markdown.match(/^## .+$/gmu)).toEqual([
    "## &lt;schema&gt;&amp;amp;",
    "## \\[link\\](target)",
    "## \\*bundle\\*",
    "## \\_under\\_",
    "## plain_field",
    "## parent\\\\.\\`code\\`<br><br>\\#\\# fake",
    "## plain.nested",
  ]);
  expect(markdown).toContain("| retained |\n|----------|\n| true     |");
  expect(markdown).toContain("| leaf | seen  |");
  expect(markdown).toContain("| value | false |");
  expect(JSON.parse(renderCliDocument(value, "json", false))).toEqual(value);
  expect(JSON.stringify(value)).toBe(original);
});

it("retains nested facts in standalone Markdown table cells and mixed arrays", async () => {
  const value = [
    {
      details: { path: "alpha.txt" },
      entries: [{ path: "sub/beta.txt" }],
      mixed: ["selected", { nested: "caller|value" }],
    },
  ];
  const renderer = await createMarkdownRenderer(process.cwd(), {
    linkify: false,
  });
  const render = (value: unknown) =>
    renderedText(
      parseFragment(renderer.render(renderCliDocument(value, "md", false))),
    );
  const rendered = render(value);
  expect(rendered).toContain('{"path":"alpha.txt"}');
  expect(rendered).toContain('[{"path":"sub/beta.txt"}]');
  const literal = "colon: :) ;-) x) #tag &#58;";
  const renderedLiteral = render({ [literal]: literal });
  expect(renderedLiteral.split(literal)).toHaveLength(3);
  expect(rendered).toContain("caller|value");
  expect(rendered).not.toContain("[object Object]");
  expect(render({ mixed: [1, { path: "retained" }] })).toContain(
    '{"path":"retained"}',
  );
  expect(JSON.parse(renderCliDocument(value, "json", false))).toEqual(value);
});

workspaceCliTest(
  "preserves archive inventory facts through public Markdown and JSON output",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-markdown-archive-facts-");
    const archive = join(root, "fixture.zip");
    await writeOrderedZip(archive, ["alpha.txt", "sub/beta.txt"]);
    const markdown = await cli.run({
      arguments: ["inspect-artifact", archive, "--format", "md"],
    });
    const json = await cli.run({
      arguments: ["inspect-artifact", archive, "--json"],
    });
    expect(markdown.exitCode).toBe(0);
    expect(json.exitCode).toBe(0);
    for (const entry of ["alpha.txt", "sub/beta.txt"]) {
      expect(markdown.stdout).toContain(entry);
      expect(json.stdout).toContain(entry);
    }
    expect(markdown.stdout).not.toContain("[object Object]");
  },
);

it("distinguishes literal dotted keys from nested Markdown heading paths", async () => {
  const value = {
    "build.id": { value: "literal" },
    build: { id: { value: "nested" }, "id.name": { value: "dotted leaf" } },
    '"build.id"': { value: "quoted" },
    "": { value: "empty" },
    '""': { value: "two quotes" },
  };
  const markdown = renderCliDocument(value, "md", false);
  const renderer = await createMarkdownRenderer(process.cwd(), {
    linkify: false,
  });
  const headings = parseFragment(renderer.render(markdown))
    .childNodes.filter((node) => "tagName" in node && node.tagName === "h2")
    .map((node) => renderedText(node).replace(/ \u200b$/u, ""));
  expect(headings).toEqual([
    '"build.id"',
    "build.id",
    'build."id.name"',
    String.raw`"\"build.id\""`,
    '""',
    String.raw`"\"\""`,
  ]);
  expect(JSON.parse(renderCliDocument(value, "json", false))).toEqual(value);
});

it("restores Markdown heading paths when leaving nested sections", () => {
  const markdown = renderCliDocument(
    {
      inventory: {
        files: { configuration: { owner: "operator" }, summary: { count: 1 } },
        coverage: { status: "complete" },
      },
      provenance: { source: "local" },
    },
    "md",
    false,
  );
  expect(markdown.match(/^## .+$/gmu)).toEqual([
    "## inventory.files.configuration",
    "## inventory.files.summary",
    "## inventory.coverage",
    "## provenance",
  ]);
});

it("renders shared Markdown branches twice and rejects ancestor cycles", () => {
  const shared = { nested: { answer: 42 } };
  const text = renderCliDocument(
    { first: shared, second: shared },
    "md",
    false,
  );
  expect(text.match(/^## .+$/gmu)).toEqual([
    "## first.nested",
    "## second.nested",
  ]);
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  expect(() => renderCliDocument(cycle, "md", false)).toThrow(TypeError);
});

it("renders deep Markdown sections and restores the parent path for siblings", () => {
  const depth = 4000;
  const leaf = { answer: 42 };
  let branch: unknown = leaf;
  for (let i = 0; i < depth; i++) branch = { next: branch };
  const markdown = renderCliDocument({ branch, sibling: leaf }, "md", false);
  const table = renderCliDocument(leaf, "md", false).trimEnd();
  expect(markdown).toBe(
    `## branch${".next".repeat(depth)}\n\n${table}\n\n## sibling\n\n${table}\n`,
  );
});
