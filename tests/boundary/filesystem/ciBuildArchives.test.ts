import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { z } from "zod";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  executeWorkflowFixture,
  workflowGit,
} from "../../support/workflowGit.js";
import { readWorkflow, stepsSchema } from "../../support/workflowSteps.js";
import { listFixtureFiles } from "../../support/workspace/listFixtureFiles.js";
import { writeFixtureFiles } from "../../support/workspace/writeFixtureFiles.js";

const archive = "scripts/ci/archive-build-sources.sh";

const filteredCheckout = async (rules: string, paths: string[]) => {
  const source = await createTestTempDirectory("rea-archive-source-");
  await workflowGit(source, ["init", "-q", "--template="]);
  await workflowGit(source, ["config", "uploadpack.allowFilter", "true"]);
  await writeFixtureFiles(
    source,
    Object.fromEntries(paths.map((path) => [path, path])),
  );
  await workflowGit(source, ["add", "--force", "."]);
  await workflowGit(source, ["commit", "-qm", "build inputs"]);

  const root = await createTestTempDirectory("rea-build-archive-");
  await workflowGit(root, ["init", "-q", "--template="]);
  await workflowGit(root, [
    "remote",
    "add",
    "origin",
    pathToFileURL(source).href,
  ]);
  await workflowGit(root, [
    "fetch",
    "--filter=blob:none",
    "--depth=1",
    "origin",
    "HEAD",
  ]);
  await workflowGit(root, [
    "sparse-checkout",
    "set",
    "--no-cone",
    ...rules.trim().split("\n"),
  ]);
  await workflowGit(root, ["checkout", "--detach", "FETCH_HEAD"]);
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

    const nixChecks = [
      "src/adb/AdbCommand.test.ts",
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
      ".npmrc",
      ".nvmrc",
      "package.json",
      "package-lock.json",
      "native/windows/src/addon.cc",
      archive,
      "src/main.ts",
      "tsconfig.build.json",
      "scripts/verify/termux/in-app.sh",
      "scripts/verify/termux/jvm-in-app.sh",
      ...(target === "nix"
        ? ["flake.nix", "nix/package.nix"]
        : ["website/README.md"]),
    ];
    const root = await filteredCheckout(rules, [
      ...inputs,
      ...hostInputs,
      ...nixChecks,
      "docs/releases/notes.json",
      "tests/acceptance/example.test.ts",
      "website/locales/fr/messages.po",
    ]);
    if (target === "nix") inputs.push(...nixChecks);
    const expected = inputs.toSorted();
    const selected = (await listFixtureFiles(root)).filter(
      (path) => !path.startsWith(".git/"),
    );
    expect(selected, file).toEqual([...expected, ...hostInputs].toSorted());
    const missing = () =>
      workflowGit(root, ["rev-list", "--objects", "--missing=print", "HEAD"]);
    const before = await missing();
    expect(before).toMatch(/^\?/mu);
    if (process.platform === "win32") continue;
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
      { cwd: root },
    );
    const archived = stdout
      .trim()
      .split("\n")
      .filter((path) => !path.endsWith("/"));
    expect(archived.toSorted(), file).toEqual(expected);
    expect(await missing()).toBe(before);
  }
});
