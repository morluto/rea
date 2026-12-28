import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { z } from "zod";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { sparseCheckoutFiles, workflowGit } from "../../support/workflowGit.js";
import { readWorkflow, stepsSchema } from "../../support/workflowSteps.js";

const workflow = z.object({
  jobs: z.record(z.string(), z.object({ steps: stepsSchema })),
});

it("keeps package, build and fixture inputs for runtime verifier checkouts", async () => {
  const rules = new Set<string>();
  for (const [file, job = file] of [
    ["ghidra-bridge-sources"],
    ["real-agentenv"],
    ["real-apk-signature"],
    ["real-binary-layout"],
    ["real-browser"],
    ["real-cutter", "cutter-upstream"],
    ["real-ghidra-windows", "verify"],
    ["real-go-binary"],
    ["real-hopper", "verify"],
    ["real-hopper-linux", "clean-setup"],
    ["real-hopper-linux", "verify"],
    ["real-javascript-recovery"],
    ["real-recorded-crash"],
    ["real-web-network-captures"],
    ["real-web-runtime"],
    ["real-web-source-map"],
  ] as const) {
    const { jobs } = workflow.parse(await readWorkflow(`${file}.yml`));
    const steps = jobs[job]!.steps;
    const checkouts = steps.filter((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkouts, job).toHaveLength(1);
    const options = checkouts[0]!.with;
    expect(options?.["sparse-checkout-cone-mode"], job).toBe(false);
    rules.add(z.string().parse(options?.["sparse-checkout"]));
  }
  expect(rules.size).toBe(1);

  const { files } = z
    .object({ files: z.array(z.string()).min(1) })
    .parse(JSON.parse(await readFile("package.json", "utf8")));
  const tracked = await workflowGit(process.cwd(), [
    "ls-files",
    "-z",
    "--",
    ...files,
    ".github/actions",
    "patches",
  ]);
  const inputs = new Set([
    ...tracked.split("\0").filter(Boolean),
    ".agents/skills/reverse-engineer-anything/SKILL.md",
    ".npmrc",
    ".nvmrc",
    "LICENSE",
    "README.md",
    "package.json",
    "package-lock.json",
    "scripts/ci/install-npm-toolchain.mjs",
    "scripts/fixtures/javascript-recovery/package-lock.json",
    "scripts/fixtures/web-source-map-toolchain/package-lock.json",
    "scripts/prepare.mjs",
    "scripts/verify-browser-runtime.mjs",
    "src/main.ts",
    "tests/conformance/c/arm.c",
    "tests/conformance/ghidra/fixture-toolchain.mjs",
    "tests/conformance/ghidra/loader-relocation.c",
    "tests/conformance/napi/fixture.c",
    "tests/conformance/objc/fixture.m",
    "tests/conformance/swift/fixture.swift",
    "tests/fixtures/historicalHar.ts",
    "tsconfig.build.json",
    "turbo.json",
    "website/README.md",
  ]);
  const root = await createTestTempDirectory("rea-provider-checkout-");
  const selected = await sparseCheckoutFiles(root, [...rules][0]!, [
    ...inputs,
    "CHANGELOG.md",
    "docs/releases/notes.json",
    "scripts/test-website.py",
    "scripts/verify/advertised-schemas/tools/example.json",
    "src/domain/unrelated.test.ts",
    "tests/acceptance/unrelated.test.ts",
    "tests/conformance/ghidra/unrelated.test.ts",
    "tests/fixtures/unrelated.ts",
    "tests/support/unrelated.ts",
    "website/worker.mjs",
  ]);
  expect(selected).toEqual([...inputs].toSorted());
});
