import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";
import { z } from "zod";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { copyScriptsWithImports } from "../../support/scriptImportClosure.js";
import {
  executeWorkflowFixture,
  workflowGit,
} from "../../support/workflowGit.js";
import { readWorkflow, stepsSchema } from "../../support/workflowSteps.js";
import { listFixtureFiles } from "../../support/workspace/listFixtureFiles.js";
import { writeFixtureFiles } from "../../support/workspace/writeFixtureFiles.js";

const validator = fileURLToPath(
  new URL("../../../scripts/ci/verified-package.mjs", import.meta.url),
);
type Fixture = Awaited<ReturnType<typeof createFixture>>;
type FixtureOptions = {
  override?: Record<string, string | number>;
  manifestContents?: string;
  writeManifest?: boolean;
  version?: string;
  tag?: string;
  publication?: boolean;
};

it("validates a tarball against the exact checkout and current workflow attempt", async () => {
  const fixture = await createFixture();
  const result = await validate(fixture);

  expect(result.stdout.trim()).toBe(
    join(fixture.artifactDirectory, "package.tgz"),
  );
  expect(await readFile(fixture.output, "utf8")).toBe(
    `tarball=${join(fixture.artifactDirectory, "package.tgz")}\nversion=1.2.3\n`,
  );
});

it("rejects a workflow SHA that differs from the checked out HEAD", async () => {
  const fixture = await createFixture();

  await expectFailure(
    fixture,
    validate(fixture, "c".repeat(40)),
    "Verified package checked out source SHA mismatch",
  );
});

it.each([
  [
    "wrong checkout SHA",
    { sourceSha: "c".repeat(40) },
    "Verified package source SHA mismatch",
  ],
  ["wrong workflow run", { runId: 124 }, "workflow run ID mismatch"],
  [
    "future workflow attempt",
    { runAttempt: 3 },
    "workflow run attempt is from the future",
  ],
  [
    "wrong verifier platform",
    { platform: "darwin" },
    "verifier platform mismatch",
  ],
  [
    "wrong verifier architecture",
    { architecture: "arm64" },
    "verifier architecture mismatch",
  ],
  [
    "wrong package digest",
    { sha256: "c".repeat(64) },
    "tarball SHA-256 mismatch",
  ],
  ["old manifest schema", { schemaVersion: 1 }, "manifest schema version"],
  [
    "wrong package version",
    { packageVersion: "1.2.4" },
    "package version mismatch",
  ],
  [
    "wrong Node version",
    { nodeVersion: "v24.0.0" },
    "Node.js version mismatch",
  ],
  ["wrong release channel", { releaseTag: "next" }, "release tag mismatch"],
  [
    "invalid release channel",
    { releaseTag: "latest\noutput=injection" },
    "manifest has an invalid release tag",
  ],
  [
    "invalid package version",
    { packageVersion: "invalid\noutput=injection" },
    "package version mismatch",
  ],
])("rejects %s", async (_label, override, diagnostic) => {
  const fixture = await createFixture({ override });

  await expectFailure(fixture, validate(fixture), diagnostic);
});

it("accepts an earlier successful attempt from the same workflow run", async () => {
  const fixture = await createFixture({ override: { runAttempt: 1 } });

  await expect(validate(fixture)).resolves.toMatchObject({
    stdout: expect.any(String),
  });
});

it.each([
  [
    "malformed manifest",
    "{",
    "Could not read verified package manifest: SyntaxError",
  ],
  [
    "manifest with missing fields",
    JSON.stringify({ schemaVersion: 2 }),
    "manifest has missing or unknown fields",
  ],
])("rejects %s", async (_label, contents, diagnostic) => {
  const fixture = await createFixture({ manifestContents: contents });

  await expectFailure(fixture, validate(fixture), diagnostic);
});

it("rejects an absent manifest", async () => {
  const fixture = await createFixture({ writeManifest: false });

  await expectFailure(
    fixture,
    validate(fixture),
    "Could not read verified package manifest: Error: ENOENT",
  );
});

async function expectFailure(
  fixture: Fixture,
  operation: Promise<{ stdout: string; stderr: string }>,
  diagnostic: string,
) {
  await expect(operation).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringContaining(diagnostic),
  });
  expect(await readFile(fixture.output, "utf8")).toBe("");
}

async function createFixture({
  override = {},
  manifestContents,
  writeManifest = true,
  version = "1.2.3",
  tag = "latest",
  publication = false,
}: FixtureOptions = {}) {
  const directory = await createTestTempDirectory("rea-verified-package-");
  await workflowGit(directory, ["init", "--initial-branch=main"]);
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ name: "fixture", version }),
  );
  const inputs = ["package.json"];
  if (publication) {
    inputs.push(
      ".gitattributes",
      ".nvmrc",
      ".npmrc",
      ...(await copyScriptsWithImports(
        ["scripts/ci/prepare-npm-publication.mjs"],
        directory,
      )),
    );
    await writeFixtureFiles(directory, {
      ".gitattributes": "* text=auto eol=lf\n",
      ".nvmrc": `${process.versions.node}\n`,
      ".npmrc": "engine-strict=true\n",
      "src/main.ts": "excluded source",
      "nested/package.json": "excluded duplicate",
      "nested/scripts/ci/prepare-npm-publication.mjs": "excluded duplicate",
    });
  }
  await workflowGit(directory, ["add", "."]);
  await workflowGit(directory, [
    "commit",
    "-m",
    "test: verified package fixture",
  ]);
  const sourceSha = await workflowGit(directory, ["rev-parse", "HEAD"]);
  if (publication) {
    const { jobs } = z
      .object({ jobs: z.object({ publish: z.object({ steps: stepsSchema }) }) })
      .parse(await readWorkflow("release.yml"));
    const checkout = jobs.publish.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    )?.with;
    expect(checkout).toMatchObject({
      ref: "${{ github.sha }}",
      "persist-credentials": false,
      "sparse-checkout-cone-mode": false,
    });
    await workflowGit(directory, [
      "sparse-checkout",
      "set",
      "--no-cone",
      ...z.string().parse(checkout?.["sparse-checkout"]).trim().split("\n"),
    ]);
    expect(
      (await listFixtureFiles(directory)).filter(
        (path) => !path.startsWith(".git/"),
      ),
    ).toEqual(inputs.toSorted());
    expect(await workflowGit(directory, ["rev-parse", "HEAD"])).toBe(sourceSha);
  }
  const artifactDirectory = join(directory, ".cache", "verified-package");
  await mkdir(artifactDirectory, { recursive: true });
  const archive = "verified tarball fixture";
  await writeFile(join(artifactDirectory, "package.tgz"), archive);
  const manifest = {
    schemaVersion: 2,
    sourceSha,
    runId: 123,
    runAttempt: 2,
    platform: "linux",
    architecture: "x64",
    packageVersion: version,
    nodeVersion: process.version,
    releaseTag: tag,
    sha256: createHash("sha256").update(archive).digest("hex"),
    ...override,
  };
  if (writeManifest)
    await writeFile(
      join(artifactDirectory, "manifest.json"),
      manifestContents ?? JSON.stringify(manifest),
    );
  const output = join(directory, "github-output");
  await writeFile(output, "");
  return {
    directory,
    sourceSha,
    artifactDirectory,
    output,
    version,
    tag,
    integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
  };
}

function validate(fixture: Fixture, sourceSha = fixture.sourceSha) {
  return executeWorkflowFixture(
    process.execPath,
    [validator, "validate", fixture.artifactDirectory],
    {
      cwd: fixture.directory,
      env: {
        ...process.env,
        GITHUB_SHA: sourceSha,
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_OUTPUT: fixture.output,
      },
    },
  );
}

async function preparePublication(fixture: Fixture, published = "false") {
  const scripts = join(fixture.directory, "scripts", "ci");
  if (published !== "retain")
    await writeFile(
      join(fixture.directory, "registry-state.json"),
      JSON.stringify({
        status:
          published === "unknown" ? 503 : published === "false" ? 404 : 200,
        body: {
          name: "rea-agents",
          versions: {
            [fixture.version]: {
              name: "rea-agents",
              version: fixture.version,
              dist: { integrity: fixture.integrity },
            },
          },
          "dist-tags": { [fixture.tag]: fixture.version },
        },
      }),
    );
  await writeFile(
    join(scripts, "invoke.mjs"),
    `
import { readFile } from "node:fs/promises";
import { prepareNpmPublication } from "./prepare-npm-publication.mjs";
const state = JSON.parse(await readFile("registry-state.json", "utf8"));
await prepareNpmPublication(async (url) => {
  if (url === "https://registry.npmjs.org/rea-agents/" + Object.keys(state.body.versions)[0] && state.status === 404)
    return new Response(null, { status: 404 });
  if (url !== "https://registry.npmjs.org/rea-agents") throw new Error("Unexpected registry origin");
  return Response.json(state.body, { status: state.status });
});
`,
  );
  return executeWorkflowFixture(
    process.execPath,
    [join(scripts, "invoke.mjs")],
    {
      cwd: fixture.directory,
      env: {
        ...process.env,
        GITHUB_SHA: fixture.sourceSha,
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_OUTPUT: fixture.output,
      },
    },
  );
}

it.each([
  { version: "1.2.3", tag: "latest", published: "false" },
  { version: "1.2.3-rc.1", tag: "next", published: "true" },
])(
  "prepares $tag publication without installed dependencies (already published: $published)",
  async ({ version, tag, published }) => {
    const fixture = await createFixture({ version, tag, publication: true });
    await preparePublication(fixture, published);
    expect(await readFile(fixture.output, "utf8")).toBe(
      `tag=${tag}\npublished=${published}\n`,
    );
  },
);

it.each([
  ["old schema", { schemaVersion: 1 }, "manifest schema version"],
  [
    "wrong source",
    { sourceSha: "c".repeat(40) },
    "Verified package source SHA mismatch",
  ],
  ["wrong run", { runId: 124 }, "workflow run ID mismatch"],
  [
    "future attempt",
    { runAttempt: 3 },
    "workflow run attempt is from the future",
  ],
  ["wrong Node", { nodeVersion: "v24.0.0" }, "Node.js version mismatch"],
  ["wrong version", { packageVersion: "1.2.4" }, "package version mismatch"],
  ["wrong archive", { sha256: "c".repeat(64) }, "tarball SHA-256 mismatch"],
  [
    "unknown channel",
    { releaseTag: "beta\noutput=injection" },
    "manifest has an invalid release tag",
  ],
] as const)(
  "refuses issuer-side %s without installed dependencies",
  async (_label, override, diagnostic) => {
    const fixture = await createFixture({ override, publication: true });
    await expectFailure(fixture, preparePublication(fixture), diagnostic);
  },
);

it.each([
  { version: "1.2.3", tag: "next" },
  { version: "1.2.3-rc.1", tag: "latest" },
])("refuses $version on $tag before querying npm", async ({ version, tag }) => {
  const fixture = await createFixture({ version, tag, publication: true });
  await expectFailure(
    fixture,
    preparePublication(fixture, "unknown"),
    "Verified package release tag mismatch",
  );
});

it("retains same-run reuse and rejects failed registry lookups", async () => {
  const fixture = await createFixture({
    override: { runAttempt: 1 },
    publication: true,
  });
  await expectFailure(
    fixture,
    preparePublication(fixture, "unknown"),
    "npm registry lookup failed: HTTP 503",
  );
  await preparePublication(fixture);
  expect(await readFile(fixture.output, "utf8")).toBe(
    "tag=latest\npublished=false\n",
  );
});

it("refreshes registry identity when an accepted upload reports a failed command", async () => {
  const fixture = await createFixture({ publication: true });
  await preparePublication(fixture, "false");
  expect(await readFile(fixture.output, "utf8")).toBe(
    "tag=latest\npublished=false\n",
  );
  await expect(
    executeWorkflowFixture(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
import { readFile, writeFile } from "node:fs/promises";
const path = "registry-state.json";
const state = JSON.parse(await readFile(path, "utf8"));
state.status = 200;
await writeFile(path, JSON.stringify(state));
process.exitCode = 1;
`,
      ],
      { cwd: fixture.directory },
    ),
  ).rejects.toMatchObject({ code: 1 });
  await writeFile(fixture.output, "");
  await preparePublication(fixture, "retain");
  expect(await readFile(fixture.output, "utf8")).toBe(
    "tag=latest\npublished=true\n",
  );
});

it.each([
  [
    "integrity",
    "Published npm integrity differs from the original qualified package",
  ],
  [
    "channel",
    "Expected npm latest to select 1.2.3, observed missing; refusing to change an existing dist-tag",
  ],
])(
  "refuses existing registry %s drift before returning publication intent",
  async (kind, diagnostic) => {
    const fixture = await createFixture({ publication: true });
    if (kind === "integrity") fixture.integrity = "sha512-wrong";
    else fixture.tag = "next";
    await expectFailure(
      fixture,
      preparePublication(fixture, "true"),
      diagnostic,
    );
  },
);
