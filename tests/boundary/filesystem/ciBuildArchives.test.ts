import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  executeWorkflowFixture,
  sparseCheckoutFiles,
  workflowGit,
} from "../../support/workflowGit.js";
import { readWorkflow, stepsSchema } from "../../support/workflowSteps.js";

const archive = "scripts/ci/archive-build-sources.sh";

it("delivers tracked package files and Nix checks through sparse container builds", async () => {
  const { files } = z
    .object({ files: z.array(z.string()) })
    .parse(JSON.parse(await readFile("package.json", "utf8")));
  const tracked = await workflowGit(process.cwd(), [
    "ls-files",
    "-z",
    "--",
    ...files,
  ]);
  for (const [file, job, target] of [
    ["real-client-registration.yml", "scoped-catalog", "clients"],
    ["nix.yml", "check", "nix"],
  ] as const) {
    const { jobs, on } = z
      .object({
        jobs: z.record(z.string(), z.object({ steps: stepsSchema })),
        on: z.object({
          pull_request: z.object({ paths: z.array(z.string()) }),
        }),
      })
      .parse(await readWorkflow(file));
    expect(on.pull_request.paths).toContain(archive);
    const steps = jobs[job]!.steps;
    const command = `bash ${archive} ${target} | docker run`;
    expect(steps.some((step) => step.run?.includes(command))).toBe(true);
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
    const inputs = [
      ...tracked.split("\0").filter(Boolean),
      ".agents/skills/reverse-engineer-anything/SKILL.md",
      ".npmrc",
      ".nvmrc",
      "package.json",
      "package-lock.json",
      "native/windows/src/addon.cc",
      "patches/release-please.patch",
      archive,
      "src/main.ts",
      ...(target === "nix" ? ["flake.nix", "nix/package.nix"] : []),
    ];
    const root = await createTestTempDirectory("rea-build-archive-");
    const selected = await sparseCheckoutFiles(root, rules, [
      ...inputs,
      ...nixChecks,
      "docs/releases/notes.json",
      "tests/acceptance/example.test.ts",
      "website/locales/fr/messages.po",
    ]);
    if (target === "nix") inputs.push(...nixChecks);
    const expected = inputs.toSorted();
    expect(selected, file).toEqual(expected);
    if (process.platform === "win32") continue;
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
  }
});
