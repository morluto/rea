import { cpSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { z } from "zod";
import { parse } from "yaml";
import { inspectReleaseCheckpoint } from "../../../scripts/lib/release-checkpoint.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
  type TestWorkspace,
} from "../../support/workspace/workspaceFixture.js";
import {
  executeWorkflowFixture as execFileAsync,
  workflowGit as git,
} from "../../support/workflowGit.js";

const verifier = fileURLToPath(
  new URL("../../../scripts/verify-release-checkpoint.mjs", import.meta.url),
);

const pluginManifest = (version: string, launch = version) => ({
  version,
  mcpServers: {
    rea: {
      command: "node",
      args: ["${CLAUDE_PLUGIN_ROOT}/scripts/plugin-mcp-launcher.mjs", launch],
    },
  },
});

const codexServerConfig = (version: string, launch = version) => ({
  mcpServers: {
    rea: {
      command: "node",
      args: ["./scripts/plugin-mcp-launcher.mjs", launch],
      cwd: ".",
      startup_timeout_sec: 30,
    },
  },
});

const metadataFiles = (
  version: string,
  notes: string,
  versioning?: string,
): Record<string, string> => {
  const documents = {
    ".claude-plugin/plugin.json": pluginManifest(version),
    ".codex-plugin/plugin.json": {
      version,
      mcpServers: "./.codex-plugin/mcp.json",
    },
    ".codex-plugin/mcp.json": codexServerConfig(version),
    ".cursor-plugin/plugin.json": { version },
    "mcp.json": {
      mcpServers: {
        rea: {
          command: "npx",
          args: ["-y", `rea-agents@${version}`, "mcp"],
        },
      },
    },
    "package.json": {
      name: "rea-agents",
      version,
      repository: {
        type: "git",
        url: "git+https://github.com/fixture/rea.git",
      },
    },
    "package-lock.json": { version, packages: { "": { version } } },
    ".release-please-manifest.json": { ".": version },
    "server.json": {
      version,
      packages: [{ registryType: "npm", identifier: "rea-agents", version }],
    },
    "release-please-config.json": {
      ...(versioning === undefined ? {} : { versioning }),
      "changelog-sections": [
        { type: "feat", hidden: false },
        { type: "fix", hidden: false },
        { type: "chore", hidden: true },
      ],
    },
  };
  return {
    ...Object.fromEntries(
      Object.entries(documents).map(([name, value]) => [
        name,
        JSON.stringify(value),
      ]),
    ),
    "src/generatedPackageMetadata.ts": `export const METADATA = {\n  version: "${version}",\n};\n`,
    "CHANGELOG.md": `# Changelog\n\n## [${version}]\n\n${notes}\n`,
  };
};

async function metadata(
  directory: string,
  version: string,
  notes: string,
  versioning?: string,
) {
  for (const [name, content] of Object.entries(
    metadataFiles(version, notes, versioning),
  )) {
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await writeFile(join(directory, name), content);
  }
}

const RELEASED = "b1".repeat(20);
const CHANGED = "3f1c9a7e5b2d8046c1e7f3a9b5d204681ce7f3a9";
const SOURCE = "5e".repeat(20);
const CANDIDATE = "ca".repeat(20);
const breakingHeading = "### ⚠ BREAKING CHANGES\n\n";
const omittedMigration = "migration notes omit unreleased breaking changes";

interface RecordedRelease {
  readonly commits?: readonly {
    readonly sha: string;
    readonly subject: string;
    readonly footer?: string;
  }[];
  readonly version?: string;
  readonly notes?: string;
  readonly versioning?: string;
  readonly main?: boolean;
  readonly sourceFiles?: Readonly<Record<string, string>>;
  readonly files?: Readonly<Record<string, string>>;
}

const inspectRecorded = ({
  commits = [
    { sha: CHANGED, subject: "fix(contracts)!: require absolute paths (#948)" },
  ],
  version = "6.0.0",
  notes = `${breakingHeading}* Use absolute paths. See #948.`,
  versioning,
  main = false,
  sourceFiles,
  files,
}: RecordedRelease) => {
  const snapshots: Record<string, Record<string, string>> = {
    [SOURCE]: {
      ...metadataFiles("5.0.0", "Previous release", versioning),
      ...sourceFiles,
    },
    [CANDIDATE]: { ...metadataFiles(version, notes, versioning), ...files },
  };
  const recordedGit = async (args: readonly string[]) => {
    const target = args.at(-1) ?? "";
    switch (args[0]) {
      case "show": {
        const [sha = "", path = ""] = target.split(":");
        const content = snapshots[sha]?.[path];
        if (content === undefined) throw new Error(`Missing ${target}`);
        return content;
      }
      case "merge-base":
        return "";
      case "rev-parse":
        if (target === `${CANDIDATE}^1`) return SOURCE;
        if (target === "refs/tags/rea-agents-5.0.0^{commit}") return RELEASED;
        break;
      case "log":
        return commits
          .map(
            ({ sha, subject, footer }) =>
              `${sha}\0${subject}\0${[subject, footer].filter(Boolean).join("\n\n")}\n\0`,
          )
          .join("");
      default:
    }
    throw new Error(`Unexpected git ${args.join(" ")}`);
  };
  return inspectReleaseCheckpoint(
    recordedGit,
    main
      ? {
          phase: "publish",
          stage: "source",
          releaseBranch: "main",
          sourceSha: CANDIDATE,
        }
      : {
          phase: "prepare",
          stage: "candidate",
          releaseBranch: `release/${version}`,
          sourceSha: SOURCE,
          candidateSha: CANDIDATE,
        },
  );
};

const expectMigration = async (release: RecordedRelease, accepted: boolean) => {
  const result = inspectRecorded(release);
  if (accepted) await expect(result).resolves.toHaveProperty("missingNotes");
  else await expect(result).rejects.toThrow(omittedMigration);
};

const breakingFooter = (footer: string) => [
  {
    sha: CHANGED,
    subject: "fix(contracts)!: change path inputs",
    footer: `BREAKING CHANGE: ${footer}`,
  },
];

interface ReleaseSeed {
  readonly directory: string;
  readonly releasedSha: string;
  readonly ancestryDirectory: string;
  defaultAncestry?: ReturnType<typeof commitAncestry>;
}

const seedWorkspaces: TestWorkspace[] = [];
const seedPromises = new Map<string, Promise<ReleaseSeed>>();

const releaseSeed = (versioning?: string): Promise<ReleaseSeed> => {
  const key = versioning ?? "default";
  const existing = seedPromises.get(key);
  if (existing !== undefined) return existing;

  const pending = (async (): Promise<ReleaseSeed> => {
    const workspace = await createTestWorkspace("rea-release-checkpoint-seed-");
    seedWorkspaces.push(workspace);
    const directory = workspace.path("baseline");
    await mkdir(directory, { recursive: true });
    await git(directory, ["init", "--initial-branch=main"]);
    await metadata(directory, "4.0.0", "Initial release", versioning);
    await git(directory, ["add", "."]);
    await git(
      directory,
      ["commit", "-m", "chore: seed"],
      "2026-01-01T00:00:00Z",
    );
    await git(directory, ["switch", "-c", "release/5.0.0"]);
    await metadata(directory, "5.0.0", "Previous release", versioning);
    await git(directory, ["add", "."]);
    await git(
      directory,
      ["commit", "-m", "chore: release 5.0.0"],
      "2026-01-03T00:00:00Z",
    );
    const releasedSha = await git(directory, ["rev-parse", "HEAD"]);
    await git(directory, ["config", "--local", "tag.gpgsign", "true"]);
    await git(directory, ["-c", "core.editor=true", "tag", "rea-agents-5.0.0"]);
    expect(
      await git(directory, ["cat-file", "-t", "refs/tags/rea-agents-5.0.0"]),
    ).toBe("commit");
    await git(directory, ["switch", "main"]);
    return {
      directory,
      releasedSha,
      ancestryDirectory: workspace.path("ancestry"),
    };
  })();
  seedPromises.set(key, pending);
  return pending;
};

afterAll(async () => {
  await Promise.allSettled(
    Array.from(
      seedPromises.values(),
      async (seed) => (await seed).defaultAncestry,
    ),
  );
  const cleanup = await Promise.allSettled(
    seedWorkspaces.map(({ root }) => removeTestWorkspace(root)),
  );
  const failures = cleanup.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length > 0)
    throw new AggregateError(
      failures,
      "Could not remove release checkpoint seeds",
    );
});

const defaultSubject = "fix(contracts)!: require absolute paths (#948)";

async function commitAncestry(
  directory: string,
  subject: string,
  footer: string,
  mergePullRequest = false,
) {
  if (mergePullRequest) {
    await git(directory, ["switch", "-c", "change/contracts"]);
  }
  await writeFile(
    join(directory, "behavior.txt"),
    "Unreleased mainline behavior\n",
  );
  await git(directory, ["add", "."]);
  await git(
    directory,
    ["commit", "-m", subject, "-m", footer],
    "2026-01-02T00:00:00Z",
  );
  if (mergePullRequest) {
    await git(directory, ["switch", "main"]);
    await git(
      directory,
      [
        "merge",
        "--no-ff",
        "change/contracts",
        "-m",
        "Merge pull request #948 from fixture/absolute-paths",
        "-m",
        subject,
      ],
      "2026-01-02T00:00:00Z",
    );
  }
  const changedSha = await git(directory, ["rev-parse", "HEAD"]);
  await git(directory, [
    "merge",
    "--no-ff",
    "release/5.0.0",
    "-m",
    "chore: sync published baseline",
  ]);
  const sourceSha = await git(directory, ["rev-parse", "HEAD"]);
  return { sourceSha, changedSha };
}

async function fixture(
  subject = defaultSubject,
  footer = "",
  options: { mergePullRequest?: boolean; versioning?: string } = {},
) {
  const seed = await releaseSeed(options.versioning);
  const directory = await createTestTempDirectory("rea-release-ancestry-");
  const prepare = (target: string) => {
    cpSync(seed.directory, target, { recursive: true, dereference: true });
    return commitAncestry(target, subject, footer, options.mergePullRequest);
  };
  let ancestry;
  if (subject === defaultSubject && !footer && !options.mergePullRequest) {
    seed.defaultAncestry ??= prepare(seed.ancestryDirectory);
    ancestry = await seed.defaultAncestry;
    cpSync(seed.ancestryDirectory, directory, {
      recursive: true,
      dereference: true,
    });
  } else {
    ancestry = await prepare(directory);
  }
  return {
    ...ancestry,
    directory,
    releasedSha: seed.releasedSha,
    versioning: options.versioning,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function candidate(
  f: Fixture,
  version: string,
  notes = "### ⚠ BREAKING CHANGES\n\n* MCP callers must use absolute paths; CLI paths remain compatible. See #948.",
) {
  await metadata(f.directory, version, notes, f.versioning);
  await git(f.directory, ["add", "."]);
  await git(
    f.directory,
    ["commit", "-m", `chore: release ${version}`],
    "2026-01-05T00:00:00Z",
  );
  return git(f.directory, ["rev-parse", "HEAD"]);
}

function verify(
  f: Pick<Fixture, "directory" | "sourceSha">,
  version = "6.0.0",
  phase = "prepare",
  stage = "candidate",
) {
  return execFileAsync(
    process.execPath,
    [
      verifier,
      "--phase",
      phase,
      "--stage",
      stage,
      "--release-branch",
      version === "main" ? "main" : `release/${version}`,
      "--source-sha",
      f.sourceSha,
    ],
    { cwd: f.directory },
  );
}

const reportSchema = z.object({
  expectedVersion: z.string(),
  baselineVersion: z.string(),
  baselineSha: z.string(),
  sourceSha: z.string(),
  applicationSha: z.string(),
  commits: z.array(
    z.object({
      sha: z.string(),
      subject: z.string(),
      conventionalTitle: z.string().optional(),
      breaking: z.boolean(),
    }),
  ),
  missingNotes: z.array(
    z.object({
      sha: z.string(),
      subject: z.string(),
      conventionalTitle: z.string().optional(),
      type: z.string().optional(),
      breaking: z.boolean(),
    }),
  ),
});

it("retains an unreleased breaking commit hidden by the side-branch chronological cutoff", async () => {
  const f = await fixture();
  const walk = (
    await git(f.directory, ["log", "--format=%H", f.sourceSha])
  ).split("\n");
  expect(walk.slice(0, walk.indexOf(f.releasedSha))).not.toContain(
    f.changedSha,
  );
  await candidate(f, "6.0.0");
  const result = await verify(f);
  const report = reportSchema.parse(JSON.parse(result.stdout));
  expect(report).toMatchObject({
    expectedVersion: "6.0.0",
    baselineVersion: "5.0.0",
    missingNotes: [],
  });
  expect(report.commits).toContainEqual({
    sha: f.changedSha,
    subject: "fix(contracts)!: require absolute paths (#948)",
    breaking: true,
  });
});

it.each([
  { marker: "title", subject: "fix(contracts)!: require absolute paths" },
  {
    marker: "merge title",
    subject: "fix(contracts)!: require absolute paths",
    mergePullRequest: true,
  },
  {
    marker: "footer",
    subject: "fix(contracts): change path inputs (#948)",
    footer: "BREAKING CHANGE: relative MCP paths are rejected",
  },
])(
  "rejects a requested minor with a breaking $marker",
  async ({ subject, footer, mergePullRequest }) => {
    const f = await fixture(subject, footer, {
      mergePullRequest: mergePullRequest ?? false,
    });
    await expect(verify(f, "5.1.0", "prepare", "source")).rejects.toMatchObject(
      {
        code: 1,
        stderr: expect.stringContaining(
          `contains unreleased breaking markers since 5.0.0: ${f.changedSha}`,
        ),
      },
    );
  },
);

it.each([
  { subject: "fix(contracts)!: require absolute paths (#948)", footer: "" },
  {
    subject: "fix(contracts): change path inputs (#948)",
    footer: "BREAKING CHANGE: relative MCP paths are rejected",
  },
])(
  "accepts a breaking minor under always-bump-minor: $subject",
  async ({ subject, footer }) => {
    const f = await fixture(subject, footer, {
      versioning: "always-bump-minor",
    });
    const report = reportSchema.parse(
      JSON.parse((await verify(f, "5.1.0", "prepare", "source")).stdout),
    );
    expect(report).toMatchObject({
      expectedVersion: "5.1.0",
      sourceSha: f.sourceSha,
      missingNotes: [],
    });
    expect(report.commits).toContainEqual({
      sha: f.changedSha,
      subject,
      breaking: true,
    });
  },
);

it("still requires migration notes for breaking minor releases", async () => {
  await expectMigration(
    {
      version: "5.1.0",
      versioning: "always-bump-minor",
      notes: "### Bug Fixes\n\nSee #948.",
    },
    false,
  );
});

it.each([
  {
    notes:
      "### ⚠ BREAKING CHANGES\n\n* **contracts:** Use absolute MCP paths. Relative paths are rejected.",
    accepted: true,
  },
  {
    notes:
      "### ⚠ BREAKING CHANGES\n\n* **contracts:** Use absolute MCP paths.\n  Relative paths are rejected.",
    accepted: true,
  },
  {
    notes: "### ⚠ BREAKING CHANGES\n\n* Use absolute MCP paths.",
    accepted: false,
  },
  {
    notes:
      "### Bug Fixes\n\n* Use absolute MCP paths. Relative paths are rejected.",
    accepted: false,
  },
  {
    notes:
      "### ⚠ BREAKING CHANGES\n\n* Use absolute MCP paths. Relative paths are rejected.",
    footer:
      "Use absolute MCP paths. Relative paths are rejected.\n\nBREAKING CHANGE: Rename the old CLI option.",
    accepted: false,
  },
  {
    notes:
      "### ⚠ BREAKING CHANGES\n\n* Use absolute MCP paths. Relative paths are rejected.\n* Rename the old CLI option.",
    footer:
      "Use absolute MCP paths.\r\nRelative paths are rejected.\r\n\r\nBREAKING CHANGE: Rename the old CLI option.",
    accepted: true,
  },
])(
  "validates generated migration text on a main release merge ($accepted): $notes",
  async ({ notes, accepted, footer }) => {
    const release: RecordedRelease = {
      commits: breakingFooter(
        footer ?? "Use absolute MCP paths.\nRelative paths are rejected.",
      ),
      version: "5.1.0",
      versioning: "always-bump-minor",
      notes,
      main: true,
    };
    await expectMigration(release, accepted);
    if (accepted)
      expect(await inspectRecorded(release)).toMatchObject({
        expectedVersion: "5.1.0",
        baselineVersion: "5.0.0",
        applicationSha: SOURCE,
      });
  },
);

it.each([
  { spacing: "adjacent", separator: "\n", includeRestart: true },
  { spacing: "separated", separator: "\n\n", includeRestart: true },
  { spacing: "separated", separator: "\n\n", includeRestart: false },
])(
  "validates $spacing list migration with restart step $includeRestart",
  async ({ separator, includeRestart }) => {
    const path = "- Set `--new-path` to an absolute path.";
    const restart = "\n- Restart the client.";
    await expectMigration(
      {
        commits: breakingFooter(
          `Migrate configuration:${separator}${path}${restart}\n\nReviewed-by: Fixture Reviewer`,
        ),
        notes: `${breakingHeading}Migrate configuration:\n\n${path}${includeRestart ? restart : ""}`,
      },
      includeRestart,
    );
  },
);

it.each([
  {
    subject: "fix(contracts)!: require absolute paths",
    version: "6.0.0",
    breaking: true,
  },
  { subject: "fix: improve diagnostics", version: "5.0.1", breaking: false },
])(
  "recognizes GitHub merge titles and PR note references for $version",
  async ({ subject, version, breaking }) => {
    const f = await fixture(subject, "", { mergePullRequest: true });
    await candidate(
      f,
      version,
      `${breaking ? "### ⚠ BREAKING CHANGES" : "### Bug Fixes"}\n\nSee #948 for the change and migration.`,
    );
    const report = reportSchema.parse(
      JSON.parse((await verify(f, version)).stdout),
    );
    expect(report.missingNotes).toEqual([]);
    expect(report.commits).toContainEqual({
      sha: f.changedSha,
      subject: "Merge pull request #948 from fixture/absolute-paths",
      conventionalTitle: subject,
      breaking,
    });
  },
);

it.each([
  {
    label: "local descriptive PR link with a different candidate repository",
    candidateRepository: "https://github.com/elsewhere/other.git",
    reference: () => "[paths](https://github.com/fixture/rea/pull/948)",
    accepted: true,
  },
  {
    label: "local descriptive issue link",
    reference: () => "[paths](https://github.com/fixture/rea/issues/948)",
    accepted: true,
  },
  {
    label: "foreign PR with the same displayed number",
    reference: () => "[#948](https://github.com/elsewhere/other/pull/948)",
    accepted: false,
  },
  {
    label: "foreign commit with the same displayed SHA",
    reference: (sha: string) =>
      `[${sha}](https://github.com/elsewhere/other/commit/${sha})`,
    accepted: false,
  },
  {
    label: "unrelated hexadecimal token",
    reference: (sha: string) => `ffff${sha.slice(0, 7)}ffff`,
    accepted: false,
  },
  {
    label: "standalone uppercase URL to a foreign commit",
    reference: (sha: string) =>
      `HTTPS://github.com/elsewhere/other/commit/${sha}`,
    accepted: false,
  },
  {
    label: "local descriptive commit link",
    reference: (sha: string) =>
      `[paths](HTTPS://GitHub.COM/fixture/rea/commit/${sha})`,
    accepted: true,
  },
  {
    label: "standalone full SHA in a source with no repository field",
    legacySource: true,
    reference: (sha: string) => sha,
    accepted: true,
  },
])(
  "validates breaking note identity using $label",
  async ({ reference, accepted, candidateRepository, legacySource }) => {
    const result = inspectRecorded({
      notes: `${breakingHeading}* Changes to path inputs ${reference(CHANGED)}.`,
      ...(legacySource === true
        ? {
            sourceFiles: {
              "package.json": '{"name":"rea-agents","version":"5.0.0"}',
            },
          }
        : {}),
      ...(candidateRepository === undefined
        ? {}
        : {
            files: {
              "package.json": JSON.stringify({
                name: "rea-agents",
                version: "6.0.0",
                repository: { url: candidateRepository },
              }),
            },
          }),
    });
    if (accepted)
      await expect(result).resolves.toMatchObject({ missingNotes: [] });
    else
      await expect(result).rejects.toThrow(`${omittedMigration}: ${CHANGED}`);
  },
);

it.each([
  { peer: "reportable", secondSubject: "fix!: require a selected target" },
  { peer: "hidden", secondSubject: "chore: adjust internal details" },
])(
  "refuses a breaking SHA abbreviation shared by a $peer commit",
  async ({ peer, secondSubject }) => {
    const prefix = "9a310de";
    const first = prefix + "1".repeat(33);
    const second = prefix + "2".repeat(33);
    const firstSubject = "fix!: require an absolute path";
    await expect(
      inspectRecorded({
        commits: [
          { sha: first, subject: firstSubject },
          { sha: second, subject: secondSubject },
        ],
        notes: `${breakingHeading}* Migration ${prefix}.`,
      }),
    ).rejects.toThrow(
      `${omittedMigration}: ${first} ${firstSubject}` +
        (peer === "reportable" ? `; ${second} ${secondSubject}` : ""),
    );
  },
);

it("does not treat an ordinary body example as a merge title or breaking declaration", async () => {
  await expect(
    inspectRecorded({
      commits: [
        {
          sha: CHANGED,
          subject: "fix: improve diagnostics",
          footer:
            "Example subject:\n\nfix(contracts)!: example only\n\n~~~text\nBREAKING CHANGE: example only\n~~~",
        },
      ],
      version: "5.0.1",
      notes: `### Bug Fixes\n\n${CHANGED}`,
    }),
  ).resolves.toMatchObject({
    commits: [{ sha: CHANGED, breaking: false }],
    missingNotes: [],
  });
});

it.each([
  {
    form: "an older release's notes",
    notes: `### Features\n\nNew tool\n\n## [5.0.0]\n\n${breakingHeading}See #948.`,
  },
  {
    form: "a fenced example",
    notes:
      "### Features\n\n~~~markdown\n### ⚠ BREAKING CHANGES\n\nSee #948.\n~~~",
  },
  {
    form: "a wrapped inline code example",
    notes: "### ⚠ BREAKING CHANGES\n\n- Syntax: `See #948\n  for details.`",
  },
])("requires genuine migration notes outside $form", async ({ notes }) => {
  await expectMigration({ notes }, false);
});

it("allows release examples with a release heading before genuine migration notes", async () => {
  await expectMigration(
    {
      notes: `- ~~~markdown\n  ## [5.0.0]\n  ~~~\n\n${breakingHeading}See #948.`,
    },
    true,
  );
});

it.each([
  {
    form: "the entire footer quoted as wrapped code",
    footer: "Use absolute MCP paths. Relative paths are rejected.",
    notes: "Example: `Use absolute MCP paths.\n  Relative paths are rejected.`",
    accepted: false,
  },
  {
    form: "a migration instruction with the exact inline options",
    footer: "Replace `--old-path` with `--mcp-path`.",
    notes: "**Replace** `--old-path` with\n  `--mcp-path`.",
    accepted: true,
  },
  {
    form: "the same instruction with a different inline option",
    footer: "Replace `--old-path` with `--mcp-path`.",
    notes: "**Replace** `--old-path` with\n  `--mcp-paths`.",
    accepted: false,
  },
  {
    form: "a different value inside an inline command",
    footer:
      'Run `rea capture --name "two  spaces"` before collecting Evidence.',
    notes: 'Run `rea capture --name "two spaces"` before collecting Evidence.',
    accepted: false,
  },
  {
    form: "a migration instruction missing its required diagram",
    footer: "Follow the diagram. ![steps](https://example.com/migration.png)",
    notes: "Follow the diagram.",
    accepted: false,
  },
  {
    form: "the original migration diagram",
    footer: "Follow the diagram. ![steps](https://example.com/migration.png)",
    notes: "Follow the diagram. ![steps](https://example.com/migration.png)",
    accepted: true,
  },
  {
    form: "equivalent emphasis and entities in diagram alt text",
    footer: "Follow ![steps & notes](migration.png)",
    notes: "Follow ![**steps** &amp; notes](migration.png)",
    accepted: true,
  },
  {
    form: "a changed migration diagram destination",
    footer: "Follow the diagram. ![steps](https://example.com/migration.png)",
    notes: "Follow the diagram. ![steps](https://example.com/other.png)",
    accepted: false,
  },
  {
    form: "changed migration diagram alt text",
    footer: "Follow the diagram. ![steps](https://example.com/migration.png)",
    notes:
      "Follow the diagram. ![other steps](https://example.com/migration.png)",
    accepted: false,
  },
  {
    form: "a migration link with the same destination and formatted label",
    footer: "Download [the replacement](https://example.com/v2).",
    notes: "Download [**the replacement**](https://example.com/v2).",
    accepted: true,
  },
  {
    form: "plain migration prose with a hyperlink added in the notes",
    footer: "Download the replacement.",
    notes: "Download [the replacement](https://example.com/v2).",
    accepted: true,
  },
  {
    form: "a migration link with a different destination",
    footer: "Download [the replacement](https://example.com/v2).",
    notes: "Download [the replacement](https://example.com/v1).",
    accepted: false,
  },
  {
    form: "a migration link reduced to its label",
    footer: "Download [the replacement](https://example.com/v2).",
    notes: "Download the replacement.",
    accepted: false,
  },
  {
    form: "the same destination linked from different words",
    footer: "Download [the replacement](https://example.com/v2) now.",
    notes: "Download [the replacement now](https://example.com/v2).",
    accepted: false,
  },
  {
    form: "a required Markdown link alongside an added link with the same destination",
    footer:
      "Download [the replacement](https://example.com/v2) and restart the client.",
    notes:
      "Download [the replacement](https://example.com/v2) and restart [the client](https://example.com/v2).",
    accepted: true,
  },
  {
    form: "a required Markdown link whose destination appears on an added link instead",
    footer:
      "Download [the replacement](https://example.com/v2) and restart the client.",
    notes:
      "Download [the replacement](https://example.com/v1) and restart [the client](https://example.com/v2).",
    accepted: false,
  },
  {
    form: "the same inline HTML link",
    footer: 'Download <a href="https://example.com/v2">the replacement</a>.',
    notes: 'Download <a href="https://example.com/v2">the replacement</a>.',
    accepted: true,
  },
  {
    form: "an inline HTML link with a changed destination",
    footer: 'Download <a href="https://example.com/v2">the replacement</a>.',
    notes: 'Download <a href="https://example.com/v1">the replacement</a>.',
    accepted: false,
  },
  {
    form: "an inline HTML link reduced to its label",
    footer: 'Download <a href="https://example.com/v2">the replacement</a>.',
    notes: "Download the replacement.",
    accepted: false,
  },
])(
  "validates migration wording from $form",
  async ({ footer, notes, accepted }) => {
    await expectMigration(
      {
        commits: breakingFooter(footer),
        notes: `${breakingHeading}- ${notes}`,
      },
      accepted,
    );
  },
);

const migrationCommand = 'mv "old config.json" "new config.json"';
const fencedMigrationCommand = `~~~sh\n${migrationCommand}\n~~~`;

const htmlMigrationBlock = "<pre>\nHeader: exact value\n</pre>";
const trailerBlock = "~~~text\nHeader: exact value\n~~~";

it.each([
  { form: "a missing command", required: fencedMigrationCommand, given: "" },
  {
    form: "a different command",
    required: fencedMigrationCommand,
    given: fencedMigrationCommand.replace("new config", "other config"),
  },
  {
    form: "an inline command",
    required: fencedMigrationCommand,
    given: `\`${migrationCommand}\``,
  },
  {
    form: "the exact fenced command",
    required: fencedMigrationCommand,
    given: fencedMigrationCommand,
    accepted: true,
  },
  {
    form: "the exact indented command",
    required: fencedMigrationCommand,
    given: `    ${migrationCommand}`,
    accepted: true,
  },
  {
    form: "a preserved HTML block",
    required: htmlMigrationBlock,
    given: htmlMigrationBlock,
    accepted: true,
  },
  { form: "an omitted HTML block", required: htmlMigrationBlock, given: "" },
  {
    form: "preserved trailer-shaped code",
    required: trailerBlock,
    given: trailerBlock,
    accepted: true,
  },
  {
    form: "changed trailer-shaped code",
    required: trailerBlock,
    given: trailerBlock.replace("exact", "another"),
  },
])(
  "requires a literal migration block: $form",
  async ({ required, given, accepted = false }) => {
    const wording = "Rename the configuration file.";
    await expectMigration(
      {
        commits: breakingFooter(
          `${wording}\n\n${required}\n\nReviewed-by: Fixture Reviewer`,
        ),
        notes: `${breakingHeading}${wording}\n\n${given}`,
      },
      accepted,
    );
  },
);

it("accepts a code-only migration when its fence starts on the footer line", async () => {
  expect(
    await inspectRecorded({
      commits: [
        {
          sha: CHANGED,
          subject: "fix(contracts): rename configuration",
          footer: `BREAKING CHANGE: ${fencedMigrationCommand}\n\nReviewed-by: Fixture Reviewer`,
        },
      ],
      notes: breakingHeading + fencedMigrationCommand,
    }),
  ).toMatchObject({ commits: [{ sha: CHANGED, breaking: true }] });
});

it.each([
  { subject: "fix: correct supported output", version: "5.0.1" },
  { subject: "feat: add an optional inspection", version: "5.1.0" },
])(
  "accepts compatible $version without a major increment",
  async ({ subject, version }) => {
    expect(
      await inspectRecorded({
        commits: [{ sha: CHANGED, subject }],
        version,
        notes: `### Changes\n\n${CHANGED} ${subject}`,
      }),
    ).toMatchObject({
      expectedVersion: version,
      commits: [{ sha: CHANGED, subject, breaking: false }],
      missingNotes: [],
    });
  },
);

it("accepts an exact prerelease version", async () => {
  expect(await inspectRecorded({ version: "6.0.0-rc.1" })).toMatchObject({
    expectedVersion: "6.0.0-rc.1",
    missingNotes: [],
  });
});

it.each(["6.01.0", "6.0", "not-a-version", "6.0.0+build"])(
  "rejects invalid release version %s",
  async (version) => {
    await expect(inspectRecorded({ version })).rejects.toThrow(
      "must contain an exact SemVer",
    );
  },
);

it.each([
  {
    path: "package.json",
    content: JSON.stringify({ name: "rea-agents", version: "5.1.0" }),
    location: "package.json",
  },
  {
    path: "package-lock.json",
    content: JSON.stringify({
      version: "6.0.0",
      packages: { "": { version: "5.1.0" } },
    }),
    location: "package-lock.json packages.root",
  },
  {
    path: "server.json",
    content: JSON.stringify({
      version: "6.0.0",
      packages: [
        { registryType: "npm", identifier: "rea-agents", version: "5.1.0" },
      ],
    }),
    location: "server.json rea-agents package",
  },
  {
    path: "src/generatedPackageMetadata.ts",
    content: 'export const METADATA = {\n  version: "5.1.0",\n};\n',
    location: "src/generatedPackageMetadata.ts",
  },
])(
  "rejects inconsistent version metadata in $location",
  async ({ path, content, location }) => {
    await expect(
      inspectRecorded({ files: { [path]: content } }),
    ).rejects.toThrow(
      `${location}@${CANDIDATE} declares 5.1.0; release branch requires 6.0.0`,
    );
  },
);

it.each([
  {
    label: "non-npm",
    packages: [
      { registryType: "oci", identifier: "rea-agents", version: "6.0.0" },
    ],
  },
  {
    label: "ambiguous",
    packages: [
      { registryType: "npm", identifier: "rea-agents", version: "6.0.0" },
      { registryType: "npm", identifier: "rea-agents", version: "5.1.0" },
    ],
  },
])("refuses invalid MCP package entries: $label", async ({ packages }) => {
  await expect(
    inspectRecorded({
      files: { "server.json": JSON.stringify({ version: "6.0.0", packages }) },
    }),
  ).rejects.toThrow(`server.json@${CANDIDATE} is malformed`);
});

it.each([
  {
    path: ".claude-plugin/plugin.json",
    manifest: pluginManifest("5.1.0", "6.0.0"),
  },
  {
    path: ".codex-plugin/plugin.json",
    manifest: { version: "5.1.0", mcpServers: "./.codex-plugin/mcp.json" },
  },
  { path: ".cursor-plugin/plugin.json", manifest: { version: "5.1.0" } },
])("rejects a stale manifest version in $path", async ({ path, manifest }) => {
  await expect(
    inspectRecorded({ files: { [path]: JSON.stringify(manifest) } }),
  ).rejects.toThrow(
    `${path}@${CANDIDATE} declares 5.1.0; release branch requires 6.0.0`,
  );
});

it.each([
  {
    path: ".claude-plugin/plugin.json",
    manifest: pluginManifest("6.0.0", "5.1.0"),
    failure: "launches version 5.1.0; release branch requires 6.0.0",
  },
  {
    path: ".codex-plugin/mcp.json",
    manifest: codexServerConfig("6.0.0", "5.1.0"),
    failure: "launches version 5.1.0; release branch requires 6.0.0",
  },
  {
    path: "mcp.json",
    manifest: {
      mcpServers: {
        rea: { command: "npx", args: ["-y", "rea-agents@5.1.0", "mcp"] },
      },
    },
    failure:
      "launches rea-agents@5.1.0; release branch requires rea-agents@6.0.0",
  },
])(
  "rejects a stale release pin in $path",
  async ({ path, manifest, failure }) => {
    const location =
      path === ".codex-plugin/mcp.json" ? ".codex-plugin/plugin.json" : path;
    await expect(
      inspectRecorded({ files: { [path]: JSON.stringify(manifest) } }),
    ).rejects.toThrow(`${location}@${CANDIDATE} ${failure}`);
  },
);

it("uses the first parent of the frozen publish merge even after HEAD advances", async () => {
  const f = await fixture(undefined, "", { versioning: "always-bump-minor" });
  await git(f.directory, ["switch", "-c", "release/5.1.0"]);
  const candidateSha = await candidate(f, "5.1.0");
  await git(f.directory, ["switch", "main"]);
  await git(f.directory, [
    "merge",
    "--no-ff",
    "release/5.1.0",
    "-m",
    "chore: merge proposed release",
  ]);
  const sourceSha = await git(f.directory, ["rev-parse", "HEAD"]);
  expect(await git(f.directory, ["rev-parse", `${sourceSha}^2`])).toBe(
    candidateSha,
  );
  const release = { ...f, sourceSha };
  const original = JSON.parse(
    (await verify(release, "5.1.0", "publish", "source")).stdout,
  );
  expect(reportSchema.parse(original)).toMatchObject({
    sourceSha,
    applicationSha: f.sourceSha,
    baselineSha: f.releasedSha,
    baselineVersion: "5.0.0",
    expectedVersion: "5.1.0",
    missingNotes: [],
  });
  await writeFile(join(f.directory, "server.json"), '{"version":"0.0.0"}');
  await git(f.directory, ["add", "server.json"]);
  await git(f.directory, ["commit", "-m", "fix: unrelated later work"]);
  expect(
    JSON.parse((await verify(release, "main", "publish", "source")).stdout),
  ).toEqual(original);
  await expect(
    verify(
      { ...f, sourceSha: await git(f.directory, ["rev-parse", "HEAD"]) },
      "main",
      "publish",
      "source",
    ),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("must advance published baseline"),
  });
});

it("reports other omitted entries for review without inventing a breaking change", async () => {
  const f = await fixture("fix: improve diagnostics");
  await candidate(f, "5.0.1", "### Bug Fixes\n\nUpdated diagnostics");
  const result = await verify(f, "5.0.1");
  expect(reportSchema.parse(JSON.parse(result.stdout)).missingNotes).toEqual([
    {
      sha: f.changedSha,
      subject: "fix: improve diagnostics",
      type: "fix",
      breaking: false,
    },
  ]);
  expect(result.stderr).toContain("additional unreleased mainline entries");
});

it("reports a missing published tag with recovery advice", async () => {
  const f = await fixture();
  await git(f.directory, ["tag", "-d", "rea-agents-5.0.0"]);
  await expect(verify(f, "6.0.0", "prepare", "source")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Fetch release tags"),
  });
});

it("rejects a published baseline outside the selected ancestry", async () => {
  const f = await fixture();
  const next = await candidate(f, "6.0.0");
  await git(f.directory, ["tag", "-f", "rea-agents-5.0.0", next]);
  await expect(verify(f, "6.0.0", "prepare", "source")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(
      "Published baseline is outside the checkpoint ancestry",
    ),
  });
});

it("reports malformed candidate JSON with the exact metadata path", async () => {
  const f = await fixture();
  await candidate(f, "6.0.0");
  await writeFile(join(f.directory, "server.json"), "{");
  await git(f.directory, ["add", "."]);
  await git(f.directory, ["commit", "-m", "chore: invalid metadata"]);
  await expect(verify(f)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/server\.json@.*contains invalid JSON/u),
  });
});

it("rejects a candidate from a different source even when versions and notes match", async () => {
  const f = await fixture();
  await git(f.directory, ["switch", "release/5.0.0"]);
  await candidate(f, "6.0.0");
  await expect(verify(f)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(
      "Candidate is outside the selected checkpoint ancestry",
    ),
  });
});

it.skipIf(process.platform === "win32").each([
  { job: "release-please", version: "6.0.0", mismatch: false },
  {
    job: "release-please",
    version: "5.1.0",
    mismatch: false,
    error: "release branch requires 6.0.0",
  },
  { job: "merged-release", version: "6.0.0", mismatch: false },
  {
    job: "merged-release",
    version: "5.1.0",
    mismatch: false,
    error: "contains unreleased breaking markers",
  },
  {
    job: "merged-release",
    version: "6.0.0",
    mismatch: true,
    error: "mismatched publication provenance",
  },
])(
  "the actual $job preflight checks $version before the next action (mismatch=$mismatch)",
  async ({ job, version, mismatch, error }) => {
    const f = await fixture();
    const sourceSha = await candidate(f, version);
    const workflow = z
      .object({
        jobs: z.object({
          [job]: z.object({
            steps: z.array(
              z.object({
                name: z.string().optional(),
                run: z.string().optional(),
              }),
            ),
          }),
        }),
      })
      .parse(
        parse(
          await readFile(
            new URL("../../../.github/workflows/release.yml", import.meta.url),
            "utf8",
          ),
        ),
      );
    const command = z
      .string()
      .parse(
        workflow.jobs[job]?.steps.find(
          (step) =>
            step.name ===
            (job === "merged-release"
              ? "Validate reviewed merge before release creation"
              : "Validate checkpoint version and ancestry before release creation"),
        )?.run,
      );
    const marker = join(f.directory, "next-release-action");
    const execution = execFileAsync(
      "bash",
      [
        "-e",
        "-o",
        "pipefail",
        "-c",
        `${command}\ntouch "$NEXT_RELEASE_ACTION_MARKER"`,
      ],
      {
        cwd: fileURLToPath(new URL("../../../", import.meta.url)),
        env: {
          ...process.env,
          GIT_DIR: join(f.directory, ".git"),
          GIT_WORK_TREE: f.directory,
          RELEASE_PHASE: "publish",
          RELEASE_BRANCH: "release/6.0.0",
          SOURCE_SHA: sourceSha,
          GITHUB_SHA: mismatch ? f.sourceSha : sourceSha,
          NEXT_RELEASE_ACTION_MARKER: marker,
        },
      },
    );
    if (!error) {
      const { stdout, stderr } = await execution;
      expect(stderr).toBe("");
      expect(reportSchema.parse(JSON.parse(stdout))).toMatchObject({
        sourceSha,
        applicationSha: f.sourceSha,
        expectedVersion: version,
      });
      expect(await readFile(marker, "utf8")).toBe("");
    } else {
      await expect(execution).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(error),
      });
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);
