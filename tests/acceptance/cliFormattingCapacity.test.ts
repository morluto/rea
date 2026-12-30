import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { expect } from "vitest";
import { parse as parseYaml } from "yaml";

import { buildManagedPeFixture } from "../../src/dotnet/ManagedPe.fixture.js";
import { analysisErrorProjectionSchema } from "../../src/domain/analysisErrorProjectionSchema.js";
import { workspaceCliTest } from "../support/cli/workspaceCliFixture.js";

const encoderFailure = (
  readField: (path: readonly string[]) => string,
  boundary = "",
) => `
  if (${readField(["operation"])} === "inspect_managed_artifact" ||
      ${readField(["data", "operation"])} === "inspect_managed_artifact" ||
      ${readField(["code"])} === "target_unavailable" ||
      ${readField(["error", "code"])} === "target_unavailable") {
    process.stderr.write("REA_AUTHORED_FORMAT_CAPACITY${boundary}\\n");
    throw new RangeError("Invalid string length");
  }
`;

const toonEncoderFailure = (boundary: string) =>
  encoderFailure((path) => ["input", ...path].join("?."), boundary);

const encoders = [
  {
    file: "/@toon-format/toon/dist/index.mjs",
    boundaries: [
      {
        signature: "function encode(input, options) {",
        failure: toonEncoderFailure(":encode"),
      },
      {
        signature: "function encodeLines(input, options) {",
        failure: toonEncoderFailure(":encodeLines"),
      },
    ],
  },
  {
    file: "/yaml/dist/doc/Document.js",
    boundaries: [
      {
        signature: "toString(options = {}) {",
        failure: encoderFailure(
          (path) => `this.getIn(${JSON.stringify(path)})`,
        ),
      },
    ],
  },
];
const encoderCapacityHook = `data:text/javascript,${encodeURIComponent(`
import { registerHooks } from "node:module";
const encoders = ${JSON.stringify(encoders)};
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const encoder = encoders.find(({ file }) => url.endsWith(file));
    if (encoder === undefined) return loaded;
    let source = String(loaded.source);
    for (const boundary of encoder.boundaries) {
      if (!source.includes(boundary.signature)) throw new Error("Pinned encoder boundary changed: " + encoder.file + " " + boundary.signature);
      source = source.replace(boundary.signature, boundary.signature + boundary.failure);
    }
    return { ...loaded, source };
  },
});
`)}`;

const markdownCapacityHook = `data:text/javascript,${encodeURIComponent(`
globalThis.String = new Proxy(String, {
  apply(target, receiver, args) {
    if (["inspect_managed_artifact", "target_unavailable"].includes(args[0])) {
      globalThis.String = target;
      process.stderr.write("REA_AUTHORED_FORMAT_CAPACITY\\n");
      throw new RangeError("Invalid string length");
    }
    return Reflect.apply(target, receiver, args);
  },
});
`)}`;

const scenarios = [
  {
    name: "default TOON",
    arguments: [],
    outcome: "success",
    boundary: ":encodeLines",
  },
  {
    name: "TOON token window",
    arguments: ["--token-limit", "3"],
    outcome: "failure",
    boundary: ":encode",
  },
  {
    name: "full YAML",
    arguments: ["--format", "yaml", "--full-output"],
    outcome: "success",
    boundary: "",
  },
  {
    name: "full Markdown",
    arguments: ["--format", "md", "--full-output"],
    outcome: "failure",
    boundary: "",
  },
] as const;

for (const { name, outcome, boundary, ...scenario } of scenarios) {
  workspaceCliTest(
    `${name} returns a typed formatting constraint after ${outcome}`,
    async ({ processes, workspace }) => {
      const target = resolve(workspace.root, "fixture.dll");
      if (outcome === "success")
        await writeFile(target, buildManagedPeFixture());
      const result = await processes.run(
        process.execPath,
        [
          "--import",
          name === "full Markdown" ? markdownCapacityHook : encoderCapacityHook,
          resolve("scripts/rea.mjs"),
          "inspect-managed-artifact",
          target,
          ...scenario.arguments,
        ],
        { cwd: workspace.root, env: { PATH: process.env.PATH ?? "" } },
      );
      expect(result.exitCode, result.stderr).toBe(1);
      expect(result.stderr.trim()).toBe(
        `REA_AUTHORED_FORMAT_CAPACITY${boundary}`,
      );
      expect(result.stdout).toContain("resource_constraint");
      expect(result.stdout).toContain("--format json");
      expect(result.stdout).toContain("formatted_characters");
      expect(result.stdout).not.toContain("[truncated:");
      expect(result.stdout).not.toContain("UNKNOWN");
      if (outcome === "failure")
        expect(result.stdout).toContain("target_unavailable");
      if (name === "full Markdown") {
        expect(result.stdout).toMatch(/^## ok\n\nfalse$/m);
        expect(result.stdout).toMatch(
          /^## error\.code\n\nresource_constraint$/m,
        );
        expect(result.stdout).toMatch(
          /^## meta\n\n(?:\|[^\n]*\|\n)*\| command +\| inspect-managed-artifact +\|$/m,
        );
      }
      if (name === "full YAML") {
        const document = parseYaml(result.stdout);
        expect(
          analysisErrorProjectionSchema.parse(document.error),
        ).toMatchObject({
          code: "resource_constraint",
          retryable: false,
          details: {
            resource: "memory",
            reported_limits: { formatted_characters: null },
          },
        });
        expect(document).toMatchObject({
          ok: false,
          meta: { command: "inspect-managed-artifact" },
        });
      }
    },
  );
}

workspaceCliTest.skipIf(process.platform === "win32")(
  "keeps the SIGPIPE outcome when the reader closes before formatting recovery",
  async ({ processes, workspace }) => {
    const child = processes.spawn(
      process.execPath,
      [
        "--import",
        encoderCapacityHook,
        resolve("scripts/rea.mjs"),
        "inspect-managed-artifact",
        workspace.path("missing.dll"),
      ],
      { cwd: workspace.root, env: { PATH: process.env.PATH ?? "" } },
    );
    child.stdout.destroy();
    child.stdin.end();
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (part: string) => {
      stderr += part;
    });
    const code = await new Promise<number | null>((done) =>
      child.once("close", done),
    );
    expect({ code, stderr }).toEqual({
      code: 141,
      stderr: "REA_AUTHORED_FORMAT_CAPACITY:encodeLines\n",
    });
  },
);
