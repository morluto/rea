import { posix } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

import { planTestSelection } from "../../../scripts/ci/test-selection.mjs";
import { readWorkflow, stepsSchema } from "../../support/workflowSteps.js";

const checks = [
  "nix/check-addon.nix",
  "nix/check-development.nix",
  "nix/check-module.nix",
  "nix/check-npm-sources.mjs",
  "nix/check-profile.nix",
  "nix/installed-mcp.mjs",
  "nix/installed.nix",
  "nix/next-profile.nix",
  "nix/terminal.mjs",
  "nix/test-home-manager-vm.nix",
  "nix/test-home-manager.nix",
  "nix/test-vm.nix",
];

it.each([
  {
    input: "the flake checks and VM fixtures",
    selected: checks,
    unrelated: ["docs/getting-started/installation.md"],
  },
  {
    input: "the managed update guard",
    selected: ["src/application/Update.ts", "src/application/UpdateRuntime.ts"],
    unrelated: [
      "src/application/UpdateRuntime.release.test.ts",
      "src/cli/updateNotice.ts",
    ],
  },
  {
    input: "the packaged CLI launcher",
    selected: [
      "scripts/rea.mjs",
      "scripts/lib/cli-compiled-runtime.mjs",
      "scripts/lib/cli-process-environment.mjs",
      "scripts/lib/runtime-admission.mjs",
    ],
    unrelated: ["scripts/lib/verifier-fixture.mjs"],
  },
])(
  "runs the Nix installed check for changes to $input",
  async ({ selected, unrelated }) => {
    const workflow = z
      .object({
        on: z.object({
          pull_request: z.object({ paths: z.array(z.string()) }),
        }),
      })
      .parse(await readWorkflow("nix.yml"));
    const paths = workflow.on.pull_request.paths;
    expect(
      [...selected, ...unrelated].filter((path) =>
        paths.some((pattern) => posix.matchesGlob(path, pattern)),
      ),
    ).toEqual(selected);
  },
);

it("requests both VM outputs in one build, even when the derivations already exist", async () => {
  const { jobs } = z
    .object({ jobs: z.object({ check: z.object({ steps: stepsSchema }) }) })
    .parse(await readWorkflow("nix.yml"));
  const command = jobs.check.steps.find((step) =>
    step.run?.includes("docker run"),
  )?.run;
  expect(command).toContain(
    "home_vm=$(nix path-info --derivation --file nix/test-home-manager.nix vm)",
  );
  expect(command).toContain(
    "system_vm=$(nix path-info --derivation --no-write-lock-file .#nixos-test)",
  );
  expect(command).toContain(
    'nix build --no-link -L "$home_vm^*" "$system_vm^*"',
  );
});

it("focuses portable tests only for known Nix checks with all owners present", () => {
  const owners = [
    "tests/boundary/filesystem/ciBuildArchives.test.ts",
    "tests/boundary/filesystem/nixRegistration.test.ts",
    "tests/boundary/filesystem/nixToolchain.test.ts",
    "tests/boundary/filesystem/nixWorkflow.test.ts",
  ];
  const workflow = ".github/workflows/nix.yml";
  const companion = "tests/evaluation/ciTestSelection.test.ts";
  const notes = [
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "docs/getting-started/installation.md",
  ];
  const plan = (files: string[], missing?: string) =>
    planTestSelection({
      files,
      event: "pull_request",
      tier: "fast",
      code: true,
      packageChecks: false,
      snapshot: {
        list: () =>
          [...new Set([workflow, companion, ...owners, ...files])].filter(
            (path) => path !== missing,
          ),
        read: (paths) => new Map(paths.map((path) => [path, ""])),
      },
    });
  for (const input of checks) {
    expect(plan([input])).toMatchObject({ mode: "selected", files: owners });
    expect(plan([input], input).mode).toBe("full");
  }
  expect(plan([...checks, ...notes, companion])).toMatchObject({
    mode: "selected",
    files: [...owners, companion],
  });
  for (const missing of [workflow, ...owners, ...notes, companion])
    expect(plan([...checks, ...notes, companion], missing).mode).toBe("full");
  for (const other of [
    "flake.nix",
    "flake.lock",
    "nix/package.nix",
    "nix/toolchain.nix",
    "nix/tsrs.nix",
    "nix/node-archives.json",
    "nix/module.nix",
    "nix/check-new.nix",
    "src/application/Update.ts",
    "README.md",
    "docs/README.md",
    workflow,
  ])
    expect(plan([...checks, other]).mode).toBe("full");
});
