import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { registryPublicationState } from "../../../.github/actions/publish-mcp/registry-state.mjs";
import { npmInvocation } from "../../../scripts/lib/npm-invocation.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { scriptImportClosure } from "../../support/scriptImportClosure.js";
import {
  commitWorkflowInputs,
  executeWorkflowFixture,
  filteredWorkflowCheckout,
  trackedWorkflowFiles,
  workflowGit,
} from "../../support/workflowGit.js";
import { readWorkflow, stepsSchema } from "../../support/workflowSteps.js";
import { listFixtureFiles } from "../../support/workspace/listFixtureFiles.js";

const server = {
  name: "io.github.fixture/rea",
  version: "6.5.0",
  description: "Released metadata",
};
const record = {
  server,
  _meta: { "io.modelcontextprotocol.registry/official": { status: "active" } },
};
const page = (servers: unknown[], metadata = {}) =>
  Response.json({ servers, metadata: { count: servers.length, ...metadata } });

async function publicationCheckouts(filename: string) {
  const { jobs } = z
    .object({
      jobs: z.object({ "publish-mcp": z.object({ steps: stepsSchema }) }),
    })
    .parse(await readWorkflow(filename));
  return jobs["publish-mcp"].steps
    .filter((step) => step.uses?.startsWith("actions/checkout@"))
    .map((step) => {
      expect(step.with).toMatchObject({
        "persist-credentials": false,
        "sparse-checkout-cone-mode": false,
      });
      return {
        inputs: step.with ?? {},
        rules: z.string().parse(step.with?.["sparse-checkout"]),
      };
    });
}

async function publicationFiles(
  paths: readonly string[],
): Promise<Record<string, string>> {
  return Object.fromEntries(
    await Promise.all(
      paths.map(async (path) => [
        path,
        await readFile(new URL(`../../../${path}`, import.meta.url), "utf8"),
      ]),
    ),
  );
}

it("checks registry metadata offline from the normal sparse publisher checkout", async () => {
  const [checkout] = await publicationCheckouts("release.yml");
  expect(checkout?.inputs.ref).toBe("${{ github.sha }}");
  const inputs = await publicationFiles([
    ".gitattributes",
    ".npmrc",
    "package.json",
    "server.json",
    ...(await trackedWorkflowFiles(".github/actions/publish-mcp")),
    ...(await scriptImportClosure([
      "scripts/verify-mcp-registry-metadata.mjs",
      ".github/actions/publish-mcp/registry-state.mjs",
    ])),
  ]);
  const source = await createTestTempDirectory("rea-mcp-source-");
  const root = await createTestTempDirectory("rea-mcp-checkout-");
  await commitWorkflowInputs(source, {
    ...inputs,
    "src/main.ts": "excluded source",
    "nested/server.json": "excluded duplicate",
    "nested/.github/actions/publish-mcp/action.yml": "excluded duplicate",
  });
  const head = await workflowGit(source, ["rev-parse", "HEAD"]);
  await filteredWorkflowCheckout(
    source,
    root,
    z.string().parse(checkout?.rules),
    ["--depth=1", "--filter=blob:none"],
  );
  await workflowGit(root, ["config", "protocol.allow", "never"]);
  expect(await workflowGit(root, ["rev-parse", "HEAD"])).toBe(head);
  expect(
    (await listFixtureFiles(root)).filter((path) => !path.startsWith(".git/")),
  ).toEqual(Object.keys(inputs).toSorted());
  for (const [path, contents] of Object.entries(inputs))
    expect(await readFile(join(root, path), "utf8")).toBe(contents);
  const npm = npmInvocation(["run", "mcp-registry:check"], process.env);
  await expect(
    executeWorkflowFixture(npm.command, npm.arguments, {
      cwd: root,
      env: { ...process.env, npm_config_offline: "true" },
    }),
  ).resolves.toMatchObject({
    stdout: expect.stringContaining("MCP Registry metadata is aligned"),
  });
});

it("loads the recovery controller against only the independently selected released metadata", async () => {
  const [controller, released] = await publicationCheckouts(
    "release-recovery.yml",
  );
  expect(controller?.inputs.ref).toBeUndefined();
  expect(released?.inputs.ref).toBe("${{ needs.verify.outputs.source_sha }}");
  expect(released?.inputs.path).toBe(".cache/release-source");
  const action = ".github/actions/publish-mcp/registry-state.mjs";
  const inputs = await publicationFiles([
    ".gitattributes",
    ...(await trackedWorkflowFiles(".github/actions/publish-mcp")),
    ...(await scriptImportClosure([action])),
  ]);
  const source = await createTestTempDirectory("rea-mcp-revisions-");
  const root = await createTestTempDirectory("rea-mcp-controller-");
  const metadata = JSON.stringify(server);
  await commitWorkflowInputs(source, {
    ...inputs,
    [action]: 'throw new Error("released controller must not run");\n',
    "server.json": metadata,
    "src/main.ts": "excluded source",
    "nested/server.json": "excluded duplicate",
    "nested/.github/actions/publish-mcp/action.yml": "excluded duplicate",
  });
  const releaseSha = await workflowGit(source, ["rev-parse", "HEAD"]);
  await writeFile(join(source, action), z.string().parse(inputs[action]));
  await writeFile(
    join(source, "server.json"),
    JSON.stringify({ ...server, version: "9.0.0" }),
  );
  await workflowGit(source, ["add", "."]);
  await workflowGit(source, ["commit", "-qm", "current controller"]);
  const controllerSha = await workflowGit(source, ["rev-parse", "HEAD"]);
  expect(controllerSha).not.toBe(releaseSha);
  await filteredWorkflowCheckout(
    source,
    root,
    z.string().parse(controller?.rules),
    ["--depth=1", "--filter=blob:none"],
  );
  expect(
    (await listFixtureFiles(root)).filter((path) => !path.startsWith(".git/")),
  ).toEqual(Object.keys(inputs).toSorted());
  await workflowGit(source, ["checkout", "--detach", releaseSha]);
  const directory = join(root, z.string().parse(released?.inputs.path));
  await mkdir(directory, { recursive: true });
  await filteredWorkflowCheckout(
    source,
    directory,
    z.string().parse(released?.rules),
    ["--depth=1", "--filter=blob:none"],
  );
  for (const checkout of [root, directory])
    await workflowGit(checkout, ["config", "protocol.allow", "never"]);
  expect(await workflowGit(root, ["rev-parse", "HEAD"])).toBe(controllerSha);
  expect(await workflowGit(directory, ["rev-parse", "HEAD"])).toBe(releaseSha);
  expect(
    (await listFixtureFiles(directory)).filter(
      (path) => !path.startsWith(".git/"),
    ),
  ).toEqual([".gitattributes", "server.json"]);
  expect(await readFile(join(directory, "server.json"), "utf8")).toBe(metadata);
  expect(await readFile(join(root, action), "utf8")).toBe(inputs[action]);
  const mock = `
import assert from "node:assert/strict";
globalThis.fetch = async (url) => {
  assert.equal(url.searchParams.get("version"), ${JSON.stringify(server.version)});
  return Response.json(${JSON.stringify({ servers: [record], metadata: { count: 1 } })});
};
`;
  const output = join(root, "output");
  await executeWorkflowFixture(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(mock)}`,
      join(root, action),
    ],
    { cwd: directory, env: { ...process.env, GITHUB_OUTPUT: output } },
  );
  expect(await readFile(output, "utf8")).toBe("exists=true\n");
});

it("finds an identical existing version after paging past substring matches", async () => {
  const urls: URL[] = [];
  const nextCursor = " next+/=";
  const result = await registryPublicationState(server, async (url: URL) => {
    urls.push(url);
    return urls.length === 1
      ? page([{ server: { ...server, name: `${server.name}-other` } }], {
          nextCursor,
        })
      : page([record]);
  });
  expect(result).toBe("present");
  expect(urls[0]?.searchParams.get("search")).toBe(server.name);
  expect(urls[0]?.searchParams.get("version")).toBe(server.version);
  expect(urls[0]?.searchParams.get("include_deleted")).toBe("true");
  expect(urls[1]?.searchParams.get("cursor")).toBe(nextCursor);
});

it.each([undefined, null, ""])(
  "treats a terminal cursor of %j as the final page",
  async (nextCursor) => {
    await expect(
      registryPublicationState(server, async () =>
        Response.json({ servers: [], metadata: { nextCursor } }),
      ),
    ).resolves.toBe("absent");
  },
);

it("does not establish absence when a page cannot be verified", async () => {
  await expect(
    registryPublicationState(
      server,
      async () => new Response("unavailable", { status: 503 }),
    ),
  ).rejects.toThrow("HTTP 503");
  await expect(
    registryPublicationState(server, async () =>
      Response.json({ metadata: {} }),
    ),
  ).rejects.toThrow("omitted servers");
  await expect(
    registryPublicationState(server, async () =>
      page([], { nextCursor: "same" }),
    ),
  ).rejects.toThrow("non-advancing cursor");
});

it.each([
  { metadata: [], error: "metadata" },
  { metadata: { count: 1 }, error: "count" },
  { metadata: { count: "0" }, error: "count" },
  { metadata: { nextCursor: 0 }, error: "invalid cursor" },
])(
  "rejects a terminal page with invalid $error ($metadata)",
  async ({ metadata, error }) => {
    await expect(
      registryPublicationState(server, async () =>
        Response.json({ servers: [], metadata }),
      ),
    ).rejects.toThrow(error);
  },
);

it("refuses changed, inactive or ambiguous published metadata", async () => {
  await expect(
    registryPublicationState(server, async () =>
      page([{ ...record, server: { ...server, description: "Different" } }]),
    ),
  ).rejects.toThrow("differs from released metadata");
  await expect(
    registryPublicationState(server, async () =>
      page([
        {
          ...record,
          _meta: {
            "io.modelcontextprotocol.registry/official": { status: "deleted" },
          },
        },
      ]),
    ),
  ).rejects.toThrow("not active");
  await expect(
    registryPublicationState(server, async () => page([record, record])),
  ).rejects.toThrow("ambiguous");
});
