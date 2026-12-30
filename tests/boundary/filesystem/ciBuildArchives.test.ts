import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  commitWorkflowInputs,
  executeWorkflowFixture,
  filteredWorkflowCheckout,
  workflowFixtureEnvironment,
  workflowGit,
} from "../../support/workflowGit.js";
import {
  readWorkflow,
  stepConditionValue,
  stepsSchema,
  workflowCheckoutRules,
} from "../../support/workflowSteps.js";
import { listFixtureFiles } from "../../support/workspace/listFixtureFiles.js";

const archive = "scripts/ci/archive-build-sources.sh";

const archiveBackfill = async (steps: z.infer<typeof stepsSchema>) => {
  const probe = steps.findIndex(
    (step) => step.name === "Detect path-limited Git backfill",
  );
  expect(probe).toBeGreaterThanOrEqual(0);
  expect(probe).toBeLessThan(
    steps.findIndex((step) => step.uses?.startsWith("actions/checkout@")),
  );
  const step = steps[probe]!;
  for (const visibility of ["public", "private", undefined]) {
    expect(
      stepConditionValue(step.if, {
        github: { event: { repository: { visibility } } },
      }),
    ).toBe(visibility === "public");
  }
  const env = resolve(await createTestTempDirectory("rea-archive-git-"), "env");
  const detect = async (version: string) => {
    await writeFile(env, "");
    await executeWorkflowFixture(
      "bash",
      ["-ec", 'git() { echo "$VERSION"; }\n' + z.string().parse(step.run)],
      {
        env: workflowFixtureEnvironment({ VERSION: version, GITHUB_ENV: env }),
      },
    );
    return (await readFile(env, "utf8")).trim() === "CI_PREFETCH_ARCHIVE=true";
  };
  expect(await detect("git version 2.54.2")).toBe(false);
  expect(await detect("unknown")).toBe(false);
  expect(await detect("git version 2.55.0")).toBe(true);
  return detect(await workflowGit(process.cwd(), ["version"]));
};

const filteredCheckout = async (rules: string, paths: string[]) => {
  const source = await createTestTempDirectory("rea-archive-source-");
  await commitWorkflowInputs(source, {
    ...Object.fromEntries(paths.map((path) => [path, path])),
    ".gitattributes": "* text=auto eol=lf\n",
  });
  const root = await createTestTempDirectory("rea-build-archive-");
  await filteredWorkflowCheckout(source, root, rules, [
    "--filter=blob:none",
    "--depth=1",
  ]);
  return root;
};

it("delivers tracked build inputs through sparse container and emulator archives", async () => {
  const { files } = z
    .object({ files: z.array(z.string()) })
    .parse(JSON.parse(await readFile("package.json", "utf8")));
  const tracked = await workflowGit(process.cwd(), [
    "ls-files",
    "-z",
    "--",
    ...files,
    "patches",
  ]);
  for (const [file, job, target] of [
    ["real-client-registration.yml", "scoped-catalog", "clients"],
    ["nix.yml", "check", "nix"],
    ["real-termux.yml", "real-termux", "termux"],
  ] as const) {
    const { jobs, on } = z
      .object({
        jobs: z.record(z.string(), z.object({ steps: stepsSchema })),
        on: z.object({
          pull_request: z.object({ paths: z.array(z.string()) }).optional(),
        }),
      })
      .parse(await readWorkflow(file));
    const steps = jobs[job]!.steps;
    const command = `bash ${archive} ${target}`;
    if (target === "termux") {
      const emulator = "scripts/verify/termux/emulator.sh";
      const script = `bash ${emulator}`;
      expect(steps.some((step) => step.with?.script === script)).toBe(true);
      expect(await readFile(emulator, "utf8")).toContain(
        `${command} > "$staging/source.tar"`,
      );
    } else {
      expect(on.pull_request?.paths).toContain(archive);
      expect(
        steps.some((step) => step.run?.includes(`${command} | docker run`)),
      ).toBe(true);
    }
    const checkout = (name: string) =>
      jobs[name]!.steps.find((step) =>
        step.uses?.startsWith("actions/checkout@"),
      )?.with;
    const options = checkout(job);
    expect(options?.["sparse-checkout-cone-mode"]).toBe(false);
    const rules = z.string().parse(options?.["sparse-checkout"]);
    if (target === "clients")
      expect(checkout("opencode-windows")).toMatchObject({
        "sparse-checkout-cone-mode": false,
        "sparse-checkout": rules,
      });

    const nixInputs = [
      "CHANGELOG.md",
      "scripts/test-website.py",
      "scripts/verify-real-browser.mjs",
      "scripts/verify/advertised-schemas/tools/example.json",
      "scripts/ci/plan.mjs",
      "scripts/fixtures/browser-network-site.mjs",
      "scripts/lint/new-comments.mjs",
      "scripts/verify/apple/fixture.mjs",
      "src/adb/AdbCommand.test.ts",
      "src/domain/desktop/zipArchive.fixture.ts",
      "tests/boundary/filesystem/nixToolchain.test.ts",
    ];
    const hostInputs =
      target === "termux"
        ? [
            ".github/actions/npm-cache/action.yml",
            "tests/fixtures/jvm/Probe.java",
          ]
        : [];
    const inputs = [
      ...tracked.split("\0").filter(Boolean),
      ".agents/skills/reverse-engineer-anything/SKILL.md",
      ".gitattributes",
      ".npmrc",
      ".nvmrc",
      "package.json",
      "package-lock.json",
      "native/windows/src/addon.cc",
      archive,
      "src/main.ts",
      "tsconfig.build.json",
      "scripts/ci/install-npm-toolchain.mjs",
      "scripts/ci/npm-toolchain-integrity.json",
      "scripts/verify/clients/workspace.mjs",
      "scripts/verify-codex-client.mjs",
      "scripts/verify/termux/in-app.sh",
      "scripts/verify/termux/jvm-in-app.sh",
      ...(target === "nix"
        ? ["flake.nix", "nix/package.nix"]
        : ["website/README.md"]),
    ];
    const paths = [
      ...inputs,
      ...hostInputs,
      ...nixInputs,
      "docs/releases/notes.json",
      "tests/acceptance/example.test.ts",
      "website/locales/fr/messages.po",
    ];
    if (target === "nix") inputs.push(...nixInputs);
    const expected = inputs.toSorted();
    const backfill =
      target !== "termux" &&
      process.platform !== "win32" &&
      (await archiveBackfill(steps));
    let excluded: string[] = [];
    for (const prefetch of backfill ? [false, true] : [false]) {
      const env = prefetch ? { CI_PREFETCH_ARCHIVE: "true" } : {};
      const root = await filteredCheckout(
        workflowCheckoutRules(rules, { env }),
        paths,
      );
      const selected = (await listFixtureFiles(root)).filter(
        (path) => !path.startsWith(".git/"),
      );
      const host = prefetch
        ? [".gitattributes", ".nvmrc", archive]
        : [...expected, ...hostInputs];
      expect(selected, file).toEqual(host.toSorted());
      const missing = async () =>
        (
          await workflowGit(root, [
            "rev-list",
            "--objects",
            "--missing=print",
            "HEAD",
          ])
        )
          .split("\n")
          .filter((line) => line.startsWith("?"))
          .sort();
      const before = await missing();
      expect(before.length).toBeGreaterThan(0);
      if (process.platform === "win32") continue;
      if (prefetch) expect(before.length).toBeGreaterThan(excluded.length);
      else excluded = before;
      await writeFile(
        resolve(root, ".gitattributes"),
        "src/main.ts export-ignore\n",
      );
      const { stdout } = await executeWorkflowFixture(
        "bash",
        [
          "-eo",
          "pipefail",
          "-c",
          'bash "$1" "$2" | tar -tf -',
          "archive",
          resolve(archive),
          target,
        ],
        { cwd: root, env: workflowFixtureEnvironment(env) },
      );
      const archived = stdout
        .trim()
        .split("\n")
        .filter((path) => !path.endsWith("/"));
      expect(archived.toSorted(), file).toEqual(expected);
      expect(await missing()).toEqual(excluded);
    }
  }
});
